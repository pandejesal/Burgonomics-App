/**
 * Shared timeout-bearing fetch for feature services that need the raw HTTP
 * status/body instead of `httpClient`'s thrown-error envelope.
 *
 * Guarantees:
 * - One `AbortController` merges the caller's signal (cancellation) with a
 *   timeout driven by `appConfig.api.timeoutMs` unless overridden.
 * - The timer stays armed until the response BODY has been buffered, not
 *   just until headers arrive: a server that stalls mid-body aborts like a
 *   slow one (fetch rejecting during `text()`), matching `httpClient` and
 *   `paymentsService.backendPost`.
 * - The returned `Response` is a buffered shim (`status`/`ok`/`headers`/
 *   `text()`/`json()` over the captured text), so callers can keep their
 *   existing `res.status` / `await res.json()` handling verbatim and a
 *   second body read can never hang after the timer is cleared.
 */
import { appConfig } from "@/core/config/env";

export interface FetchWithTimeoutOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** Hard ceiling for server-directed retry delays (see `parseRetryAfterMs`). */
export const MAX_RETRY_AFTER_MS = 30_000;

function abortError(): Error {
  const err = new Error("The operation was aborted");
  err.name = "AbortError";
  return err;
}

/**
 * Parses a `Retry-After` header value (delta-seconds or HTTP-date) into a
 * millisecond delay capped at `capMs`. Returns null for missing/invalid/
 * past values so callers fall back to their own backoff.
 */
export function parseRetryAfterMs(
  value: string | null | undefined,
  options: { now?: number; capMs?: number } = {},
): number | null {
  if (!value) return null;
  const capMs = options.capMs ?? MAX_RETRY_AFTER_MS;
  const trimmed = value.trim();
  if (!trimmed) return null;
  let ms: number;
  if (/^\d+$/.test(trimmed)) {
    ms = Number(trimmed) * 1000;
  } else {
    const at = Date.parse(trimmed);
    if (!Number.isFinite(at)) return null;
    ms = at - (options.now ?? Date.now());
  }
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return Math.min(ms, capMs);
}

export async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  options: FetchWithTimeoutOptions = {},
): Promise<Response> {
  // Partial test doubles of appConfig.env may omit `api`; never arm a 0ms
  // (immediate) abort for a non-finite/undefined budget — fall back to the
  // app's default 15s timeout instead.
  const configuredTimeout = options.timeoutMs ?? (appConfig as any)?.api?.timeoutMs;
  const timeoutMs =
    typeof configuredTimeout === "number" &&
    Number.isFinite(configuredTimeout) &&
    configuredTimeout > 0
      ? configuredTimeout
      : 15_000;
  const controller = new AbortController();
  const externalSignal = options.signal ?? init.signal ?? undefined;

  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const raw = (await fetch(url, { ...init, signal: controller.signal })) as Response & {
      text?: () => Promise<string>;
      json?: () => Promise<unknown>;
    };

    // Buffer the body while the timer is still armed. A non-abort body
    // failure reads as an empty body (the lenient behaviour every current
    // caller already relies on via `.catch(() => "")`); an abort rethrows
    // so the stall surfaces instead of silently becoming an empty success.
    let text = "";
    try {
      if (typeof raw.text === "function") {
        text = await raw.text();
      } else if (typeof raw.json === "function") {
        const parsed: unknown = await raw.json();
        text = typeof parsed === "string" ? parsed : JSON.stringify(parsed ?? "");
      }
    } catch (err) {
      if (controller.signal.aborted) throw err instanceof Error ? err : abortError();
      text = "";
    }

    const headers = (raw.headers ?? { get: () => null }) as Headers;
    const shim = {
      ok: raw.ok,
      status: raw.status,
      statusText: raw.statusText ?? "",
      headers,
      text: async () => text,
      json: async () => JSON.parse(text),
    };
    return shim as unknown as Response;
  } catch (err) {
    if (controller.signal.aborted) {
      // Normalise to a named AbortError: callers branch on `name`, and a
      // platform-specific abort DOMException still carries it.
      if (err instanceof Error && err.name === "AbortError") throw err;
      throw abortError();
    }
    throw err;
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener("abort", onExternalAbort);
  }
}
