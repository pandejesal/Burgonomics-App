/**
 * Centralised HTTP client.
 *
 * Responsibilities:
 * - Compose global request/response/error interceptors (auth, refresh,
 *   logging, offline detection).
 * - Enforce per-request timeout via `AbortController`.
 * - Retry idempotent failures with exponential backoff.
 * - Map transport failures to typed `BaseAppError` subclasses so UI code
 *   never inspects raw HTTP internals.
 */
import { appConfig, apiBaseUrlVerdict, isReleaseBuild, isStagingBuild } from "@/core/config";
import {
  MaintenanceError,
  NetworkError,
  NotFoundError,
  OfflineError,
  ServerError,
  SessionExpiredError,
  TimeoutError,
  AuthenticationError,
  UnknownError,
} from "@/core/errors";
import {
  createRegistry,
  type HttpRequest,
  type HttpResponse,
  type InterceptorRegistry,
  type RequestInterceptor,
  type ResponseInterceptor,
  type ErrorInterceptor,
} from "./interceptors";
import { parseRetryAfterMs, MAX_RETRY_AFTER_MS } from "./fetchWithTimeout";

export { MAX_RETRY_AFTER_MS };

export interface HttpClientOptions {
  baseUrl?: string;
  defaultHeaders?: Record<string, string>;
  timeoutMs?: number;
  retry?: { attempts: number; backoffMs: number };
}

/** HTTP methods that are safe to retry on transient failure. */
const IDEMPOTENT_METHODS = new Set(["GET", "PUT", "DELETE"]);

/** Single loopback definition shared by the constructor and `resolveUrl`. */
function isLoopbackHostname(hostname: string): boolean {
  return /^(localhost|127\.0\.0\.1|\[::1\]|::1|10\.0\.2\.2)$/i.test(hostname);
}

function isDevLoopbackHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" && isLoopbackHostname(url.hostname);
  } catch {
    return false;
  }
}

export class HttpClient {
  private readonly registry: InterceptorRegistry = createRegistry();
  private readonly options: Required<HttpClientOptions>;

  constructor(options: HttpClientOptions = {}) {
    const baseUrl = options.baseUrl ?? appConfig.api.baseUrl;
    // Fail closed before the first request: a production bundle pointing at a
    // blank, non-https or `.example` fixture API host must throw here rather
    // than render empty states. Explicit `--mode staging` builds only warn so
    // a staging dist can boot degraded. Dev/test builds are unaffected.
    const apiVerdict = apiBaseUrlVerdict(baseUrl, {
      staging: isStagingBuild(),
      productionGate: appConfig.env === "production" || isReleaseBuild(),
    });
    if (apiVerdict.level === "error") {
      throw new Error(apiVerdict.message);
    } else if (apiVerdict.level === "warn") {
      console.warn(apiVerdict.message);
    }
    // Cleartext API transport must be a conscious choice, never a typo'd env:
    // allow http only for local dev loopback.
    const isDevLoopback = isDevLoopbackHttpUrl(baseUrl);
    if (
      !baseUrl.startsWith("https://") &&
      !(import.meta.env?.DEV && isDevLoopback) &&
      baseUrl.length > 0
    ) {
      throw new Error(`Refusing cleartext API base URL: ${baseUrl}`);
    }
    this.options = {
      baseUrl,
      defaultHeaders: options.defaultHeaders ?? { "content-type": "application/json" },
      timeoutMs: options.timeoutMs ?? appConfig.api.timeoutMs,
      retry: options.retry ?? appConfig.api.retry,
    };
  }

  useRequest(i: RequestInterceptor) {
    this.registry.request.push(i);
    return this;
  }
  useResponse(i: ResponseInterceptor) {
    this.registry.response.push(i);
    return this;
  }
  useError(i: ErrorInterceptor) {
    this.registry.error.push(i);
    return this;
  }

  get<T>(url: string, init?: Partial<HttpRequest>) {
    return this.request<T>({ ...init, url, method: "GET" });
  }
  post<T>(url: string, body?: unknown, init?: Partial<HttpRequest>) {
    return this.request<T>({ ...init, url, method: "POST", body });
  }
  put<T>(url: string, body?: unknown, init?: Partial<HttpRequest>) {
    return this.request<T>({ ...init, url, method: "PUT", body });
  }
  patch<T>(url: string, body?: unknown, init?: Partial<HttpRequest>) {
    return this.request<T>({ ...init, url, method: "PATCH", body });
  }
  delete<T>(url: string, init?: Partial<HttpRequest>) {
    return this.request<T>({ ...init, url, method: "DELETE" });
  }

  async request<T>(
    input: Partial<HttpRequest> & { url: string; method: HttpRequest["method"] },
  ): Promise<HttpResponse<T>> {
    // Header names are case-insensitive (RFC 9110 §5.1). Canonicalise BEFORE
    // Fetch sees them: `{"content-type": "application/json"}` merged with
    // `{"Content-Type": "application/json"}` are two distinct object keys, and
    // Fetch joins them into the invalid value `application/json, application/json`
    // (Cycle 10 staging: express.json() then skipped the body on every checkout
    // lane and the route answered a field-level 400).
    const headers = Object.fromEntries(
      [...Object.entries(this.options.defaultHeaders), ...Object.entries(input.headers ?? {})].map(
        ([name, value]) => [name.toLowerCase(), value],
      ),
    );
    let req: HttpRequest = {
      url: this.resolveUrl(input.url),
      method: input.method,
      headers,
      body: input.body,
      signal: input.signal,
      timeoutMs: input.timeoutMs ?? this.options.timeoutMs,
      retry: input.retry ?? this.options.retry,
      meta: input.meta,
    };

    // Run request interceptors (e.g. auth token injection).
    for (const i of this.registry.request) req = await i(req);

    const retryConfig = req.retry ?? this.options.retry;
    const maxAttempts = IDEMPOTENT_METHODS.has(req.method) ? Math.max(1, retryConfig.attempts) : 1;

    let lastError: unknown;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        const response = await this.dispatch<T>(req);

        // Run response interceptors.
        let res = response;
        for (const i of this.registry.response) res = (await i(res, req)) as HttpResponse<T>;
        return res;
      } catch (err) {
        lastError = err;

        // A caller-aborted request is cancelled, not failed: never run error
        // interceptors (no token-refresh round-trip) and never retry it.
        // Surface the AbortError itself instead of a TimeoutError that
        // implies the server was merely slow.
        if (req.signal?.aborted) throw err;

        // Let error interceptors attempt recovery (e.g. token refresh → retry).
        for (const i of this.registry.error) {
          try {
            return (await i(err, req)) as HttpResponse<T>;
          } catch (recoveryError) {
            // An interceptor that fails with a NEW error (e.g. the auth
            // refresh retry answering 500 after the original 401) must not
            // be masked by the stale original: adopt it as the terminal
            // error so mapping/retry below reflect the recovery outcome.
            if (recoveryError !== err) lastError = recoveryError;
            /* interceptor could not recover — continue to next or rethrow */
          }
        }

        // Only retry on transient network/server errors, not client errors.
        // Judge the RECOVERY OUTCOME, not the original error: an interceptor
        // may have replaced a transient failure with a definite one (or vice
        // versa), and retrying the original would ignore that answer.
        const isRetryable = isTransientError(lastError);
        if (!isRetryable || attempt >= maxAttempts - 1) {
          throw mapTransportError(lastError);
        }

        // Exponential backoff: backoffMs * 2^attempt (e.g. 400, 800, 1600…).
        // A 429/503 that carries Retry-After overrides the floor: never retry
        // earlier than the server asked, but cap the wait so a hostile or
        // absurd header cannot park the caller indefinitely.
        const backoffDelay = retryConfig.backoffMs * Math.pow(2, attempt);
        const retryAfterMs = retryAfterDelayMs(lastError);
        const delay =
          retryAfterMs === null
            ? backoffDelay
            : Math.min(Math.max(backoffDelay, retryAfterMs), MAX_RETRY_AFTER_MS);
        await sleep(delay);
      }
    }

    throw mapTransportError(lastError);
  }

  /**
   * Perform the actual `fetch()` call with timeout enforcement.
   */
  private async dispatch<T>(req: HttpRequest): Promise<HttpResponse<T>> {
    const controller = new AbortController();
    const timeoutMs = req.timeoutMs ?? this.options.timeoutMs;

    // Merge caller signal with timeout signal.
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    // If the caller provided a signal, forward its abort to our controller.
    const onCallerAbort = () => controller.abort();
    let listeningForCaller = false;
    if (req.signal) {
      if (req.signal.aborted) {
        controller.abort();
      } else {
        req.signal.addEventListener("abort", onCallerAbort, { once: true });
        listeningForCaller = true;
      }
    }

    try {
      const fetchInit: RequestInit = {
        method: req.method,
        headers: req.headers,
        signal: controller.signal,
      };

      // Attach body for non-GET/DELETE methods.
      if (req.body !== undefined && req.method !== "GET") {
        fetchInit.body = typeof req.body === "string" ? req.body : JSON.stringify(req.body);
      }

      const raw = await fetch(req.url, fetchInit);

      // Status decides retry/mapping, so capture it before parsing and parse
      // defensively: a 5xx with a non-JSON, empty or malformed body (proxy
      // HTML labelled JSON, truncated payload) must surface as its HTTP
      // status — retryable ServerError — not as a parse SyntaxError that
      // maps to an unretryable NetworkError and loses the status.
      const contentType = raw.headers?.get?.("content-type") ?? "";
      const mediaType = contentType.toLowerCase().split(";")[0]?.trim() ?? "";
      // Structured/tree JSON media types (`application/problem+json`) carry the
      // same body shape as `application/json`; gating on the exact string
      // silently dropped their error codes into `data: null`.
      const isJsonBody =
        mediaType === "application/json" ||
        mediaType === "text/json" ||
        mediaType.endsWith("+json");
      let data: T = null as T;
      if (raw.status !== 204 && isJsonBody && typeof raw.json === "function") {
        try {
          data = (await raw.json()) as T;
        } catch (err) {
          // An abort/timeout while reading the body must reject like a
          // fetch-phase abort instead of resolving `{ ok: true, data: null }`.
          if (err instanceof Error && err.name === "AbortError") throw err;
          if (controller.signal.aborted || req.signal?.aborted) {
            const abortError = new Error("The operation was aborted.");
            abortError.name = "AbortError";
            throw abortError;
          }
          data = null as T;
        }
      }

      const response: HttpResponse<T> = {
        ok: raw.ok,
        status: raw.status,
        data,
        headers: raw.headers,
      };

      // Throw on non-2xx so error interceptors and retry logic can handle it.
      if (!raw.ok) {
        throw Object.assign(new Error(`HTTP ${raw.status}`), {
          status: raw.status,
          response,
          retryAfterMs: parseRetryAfterMs(raw.headers?.get?.("Retry-After")),
        });
      }

      return response;
    } finally {
      clearTimeout(timeoutId);
      if (listeningForCaller) req.signal?.removeEventListener("abort", onCallerAbort);
    }
  }

  private resolveUrl(url: string) {
    const base = this.options.baseUrl.replace(/\/$/, "");
    const isAbsolute =
      /^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(url) || /^[a-z][a-z0-9+.-]*:/i.test(url);
    if (!isAbsolute) return `${base}/${url.replace(/^\//, "")}`;

    // Request interceptors attach Authorization to every request. Absolute
    // URLs are code-built, but the Functions API can legitimately live on a
    // different origin from the customer API (and the Firebase emulator on
    // http://localhost). The security property enforced here is therefore the
    // one that matters for a token: never send it over CLEARTEXT to a remote
    // host. Same-origin, any HTTPS origin, and dev-local HTTP are allowed;
    // a remote http:// downgrade is refused before any fetch.
    let target: URL;
    let baseUrl: URL;
    try {
      baseUrl = new URL(this.options.baseUrl);
      target = new URL(url.startsWith("//") ? `${baseUrl.protocol}${url}` : url);
    } catch {
      throw new Error(`Refusing invalid absolute URL: ${url}`);
    }
    if (target.origin === baseUrl.origin) {
      return url.startsWith("//") ? target.toString() : url;
    }
    const devLoopback = !!import.meta.env?.DEV && isDevLoopbackHttpUrl(target.toString());
    if (target.protocol !== "https:" && !devLoopback) {
      throw new Error(
        `Refusing cleartext absolute URL off the configured API origin: ${url} (allowed origin: ${baseUrl.origin})`,
      );
    }
    return url.startsWith("//") ? target.toString() : url;
  }
}

/**
 * Capped Retry-After delay carried by a status error, if the server sent a
 * usable one (429/503 only — other statuses ignore the header here).
 */
function retryAfterDelayMs(err: unknown): number | null {
  if (!err || typeof err !== "object") return null;
  const status = Number((err as { status?: unknown }).status);
  if (status !== 429 && status !== 503) return null;
  const direct = (err as { retryAfterMs?: unknown }).retryAfterMs;
  if (typeof direct === "number" && Number.isFinite(direct) && direct > 0) {
    return Math.min(direct, MAX_RETRY_AFTER_MS);
  }
  const headers = (err as { response?: { headers?: Headers } }).response?.headers;
  return parseRetryAfterMs(headers?.get?.("Retry-After"));
}

/**
 * Determines if an error is transient (network flake, 5xx) and worth retrying.
 */
function isTransientError(err: unknown): boolean {
  // Network failures (fetch rejected).
  if (err instanceof TypeError) return true;
  // Timeout (AbortError).
  if (err instanceof Error && err.name === "AbortError") return true;
  // Server errors (5xx) — excluding a bare 503 (maintenance) which maps to
  // MaintenanceError (retryable: false). Retrying a maintenance window
  // wastes backoff time without improving the outcome. A 503 that DOES
  // carry Retry-After is a directed "come back then" signal and retries
  // once per attempt budget, waiting the capped header delay. 408 (request
  // timeout) and 429 (rate limited) are transient by definition: a later
  // attempt after backoff can succeed, unlike other 4xx refusals.
  if (err && typeof err === "object" && "status" in err) {
    const status = Number((err as { status: unknown }).status);
    if (status === 503) return retryAfterDelayMs(err) !== null;
    return status === 408 || status === 429 || status >= 500;
  }
  return false;
}

/**
 * Maps low-level transport failures (fetch rejection, HTTP status) into the
 * app's typed error taxonomy. Called from `HttpClient` and available to
 * feature code that wraps third-party SDKs.
 *
 * The mapped error keeps the HTTP `status`, the response envelope and the
 * server's body `code` (when present) as extra properties, so a feature can
 * tell a permanent 409 refusal (e.g. STORE_NOT_LINKED) apart from a transient
 * outage without re-implementing the transport. No call site is forced to
 * read them.
 */
export const mapTransportError = (err: unknown): Error =>
  attachTransportMeta(mapTransportErrorInner(err), err);

function attachTransportMeta(mapped: Error, err: unknown): Error {
  if (!err || typeof err !== "object") return mapped;
  const withMeta = mapped as Error & {
    status?: number;
    response?: unknown;
    code?: string;
  };
  const status = Number((err as { status?: unknown }).status);
  if (Number.isFinite(status)) withMeta.status = status;
  const response = (err as { response?: unknown }).response;
  if (response && typeof response === "object") {
    withMeta.response = response;
    const data = (response as { data?: unknown }).data;
    if (data && typeof data === "object") {
      const code = (data as { code?: unknown }).code;
      if (typeof code === "string" && code.trim()) withMeta.code = code;
    }
  }
  return mapped;
}

function mapTransportErrorInner(err: unknown): Error {
  if (err instanceof Error && err.name === "AbortError") return new TimeoutError();
  // A status-bearing error means the server ANSWERED: map by status before
  // the `navigator.onLine` heuristic can reclassify it. onLine is known to
  // lie (VPN/LAN quirks report false while responses still arrive), and an
  // answered 404/409 must never surface as OFFLINE.
  if (err && typeof err === "object" && "status" in err) {
    const status = Number((err as { status: unknown }).status);
    if (status === 401) return new AuthenticationError();
    if (status === 403) return new SessionExpiredError();
    if (status === 404) return new NotFoundError();
    if (status === 408) return new TimeoutError();
    if (status === 503) return new MaintenanceError();
    if (status >= 500) return new ServerError(status);
    // Unmapped 4xx keeps its previous fallthrough shape (status/code are
    // attached by attachTransportMeta) but skips the offline heuristic.
    if (err instanceof Error) return new NetworkError(err.message, err);
    return new UnknownError();
  }
  if (typeof navigator !== "undefined" && navigator.onLine === false) return new OfflineError();
  if (
    err instanceof TypeError ||
    (err instanceof Error && err.message?.includes("Failed to fetch"))
  ) {
    return new NetworkError(
      "Server unreachable. Please check connection or try again.",
      err as Error,
    );
  }
  if (err instanceof Error) return new NetworkError(err.message, err);
  return new UnknownError();
}

/** Simple promise-based sleep for backoff delays. */
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Shared singleton — feature repositories should import this. */
export const httpClient = new HttpClient();
