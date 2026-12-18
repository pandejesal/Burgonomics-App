/**
 * Canonical Cloud Functions API base.
 *
 * Extracted from the Petpooja HTTP gateway so every caller that talks to the
 * Functions app resolves the SAME base. `appConfig.api.baseUrl`
 * (`src/core/config/env.ts`) falls back to the placeholder
 * `https://api.dev.burgonomics.example`, which no browser can reach (CSP) and
 * which serves no `/checkout/fees`; using it for fee quotes was CUS-13.
 *
 * Resolution order (unchanged from the gateway):
 *   1. VITE_PETPOOJA_PROXY_URL
 *   2. VITE_FUNCTIONS_API_URL
 *   3. https://asia-south1-<VITE_FIREBASE_PROJECT_ID>.cloudfunctions.net/api
 *
 * Fails CLOSED: there is no baked-in project id. A build that configured none
 * of the three sources used to silently target the staging project from every
 * environment. A missing base is a configuration error and must be named as
 * one, not guessed. No real Firebase project id belongs in this file
 * (comments included), and `noProductionProjectLiteral.test.ts` fails the
 * suite if any src module names one.
 *
 * NOTE: `VITE_PAYMENTS_API_BASE_URL` ends in `/api/payments`, so it is NOT a
 * valid base for sibling routes such as `/checkout/fees`. Use
 * `functionsApiRoot()` for those and `defaultPaymentsBase()` for the payment
 * routes.
 */

/** Every variable that can name the Functions base, in resolution order. */
export const FUNCTIONS_BASE_ENV_VARS = [
  "VITE_PETPOOJA_PROXY_URL",
  "VITE_FUNCTIONS_API_URL",
  "VITE_FIREBASE_PROJECT_ID",
] as const;

/**
 * Thrown when no Functions base is configured. Typed so callers can turn it
 * into a non-retryable configuration error instead of a generic retry prompt.
 */
export class FunctionsBaseNotConfiguredError extends Error {
  /** The variable a deployment must set to fix this. */
  readonly variable: string;

  constructor(variable = "VITE_FUNCTIONS_API_URL") {
    super(
      variable === "VITE_FUNCTIONS_API_URL"
        ? "No Cloud Functions base is configured. Set VITE_FUNCTIONS_API_URL " +
            "(or VITE_PETPOOJA_PROXY_URL, or VITE_FIREBASE_PROJECT_ID) for this build."
        : `No usable backend base is configured. Set ${variable} to an https URL ` +
            "(or a loopback http URL for the local emulator in a dev build).",
    );
    this.variable = variable;
    this.name = "FunctionsBaseNotConfiguredError";
  }
}

const stripTrailingSlashes = (value: string): string => value.replace(/\/+$/, "");

/**
 * Hosts where cleartext http is the local emulator, never a deployment:
 * `localhost` / loopback, and `10.0.2.2` (the Android emulator's host alias).
 * Mirrors the cleartext rule in `HttpClient`.
 */
const DEV_LOOPBACK_HOSTNAMES = /^(localhost|127\.0\.0\.1|\[::1\]|::1|10\.0\.2\.2)$/i;

/**
 * True only for an http URL to a dev-loopback host in a DEV build. A remote
 * http base would carry bearer tokens and payment/consent bodies in clear
 * text, so it is never accepted.
 */
function isDevLoopbackHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === "http:" &&
      DEV_LOOPBACK_HOSTNAMES.test(url.hostname) &&
      Boolean(import.meta.env?.DEV)
    );
  } catch {
    return false;
  }
}

/**
 * Trimmed absolute base URL from an env var, or null when unset/blank.
 *
 * Blank counts as unset (CI exports empty vars; a whitespace-only value used
 * to be truthy and returned as a garbage base). A non-blank value must be
 * https, or dev-loopback http for the emulator; anything else is a
 * configuration error and fails closed rather than being handed to a
 * token-bearing request. All trailing slashes are stripped (the old
 * single-slash strip left `//` before `/payments`).
 *
 * Exported so the legacy payments base (`VITE_PAYMENTS_API_BASE_URL`) is held
 * to the same transport rule as the Functions base.
 */
export function normalizeConfiguredBase(
  raw: string | undefined,
  variable = "VITE_FUNCTIONS_API_URL",
  options: { allowRelativePath?: boolean } = {},
): string | null {
  const value = (raw ?? "").trim();
  if (!value) return null;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    // A relative path cannot name a remote host, so it cannot leak a token in
    // clear text. Callers that historically accepted one opt in. Exactly one
    // leading slash, and no backslashes, control characters or whitespace:
    // `//evil.example` is protocol-relative and `/\evil.example` is normalized
    // to it by URL parsers, while ASCII tab/LF/CR are STRIPPED by the parser
    // before it ever looks at the path (`/\t/evil.example` becomes
    // `//evil.example`). Either form would carry the bearer token off-origin,
    // so any of them is a configuration error, not a base.
    if (
      options.allowRelativePath &&
      /^\/(?!\/)/.test(value) &&
      // eslint-disable-next-line no-control-regex -- rejecting control characters is the security check
      !/[\\\u0000-\u001F\u007F\s]/.test(value)
    ) {
      return stripTrailingSlashes(value);
    }
    throw new FunctionsBaseNotConfiguredError(variable);
  }
  if (parsed.protocol !== "https:" && !isDevLoopbackHttpUrl(value)) {
    throw new FunctionsBaseNotConfiguredError(variable);
  }
  return stripTrailingSlashes(value);
}

/** Firebase project ids are letters, digits, and hyphens (no path/host chars). */
const FIREBASE_PROJECT_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/i;

export function defaultFunctionsBase(): string {
  const env = import.meta.env as Record<string, string | undefined>;
  const proxy = normalizeConfiguredBase(env.VITE_PETPOOJA_PROXY_URL, "VITE_PETPOOJA_PROXY_URL");
  if (proxy) return proxy;
  const explicit = normalizeConfiguredBase(env.VITE_FUNCTIONS_API_URL);
  if (explicit) return explicit;
  const projectId = (env.VITE_FIREBASE_PROJECT_ID ?? "").trim();
  if (projectId) {
    if (!FIREBASE_PROJECT_ID_PATTERN.test(projectId)) {
      throw new FunctionsBaseNotConfiguredError();
    }
    return `https://asia-south1-${projectId}.cloudfunctions.net/api`;
  }
  throw new FunctionsBaseNotConfiguredError();
}

const PAYMENTS_SEGMENT = "/payments";

/**
 * `<Functions base>/payments` — the origin of the payment routes.
 * Fails closed through `defaultFunctionsBase()`; never guesses a project.
 */
export function defaultPaymentsBase(): string {
  const base = defaultFunctionsBase();
  return base.endsWith(PAYMENTS_SEGMENT) ? base : `${base}${PAYMENTS_SEGMENT}`;
}

/**
 * API root for the server-owned routes that sit beside `/payments`
 * (notifications, coupons, account deletion, support). A deployment that only
 * set the legacy `VITE_PAYMENTS_API_BASE_URL` keeps working — its trailing
 * `/payments` segment is stripped — otherwise the canonical base is used, which
 * fails closed when the build configured nothing. The legacy value is held to
 * the same transport rule as the Functions base (https, or dev-loopback http).
 */
export function functionsApiRoot(configuredPaymentsBase = ""): string {
  const configured = normalizeConfiguredBase(configuredPaymentsBase, "VITE_PAYMENTS_API_BASE_URL", {
    allowRelativePath: true,
  });
  if (!configured) return defaultFunctionsBase();
  if (!configured.endsWith(PAYMENTS_SEGMENT)) return configured;
  const root = configured.slice(0, -PAYMENTS_SEGMENT.length).replace(/\/+$/, "");
  // "/payments" alone strips to an empty root — fall back to the canonical
  // base (which fails closed when nothing is configured) instead of "".
  return root || defaultFunctionsBase();
}
