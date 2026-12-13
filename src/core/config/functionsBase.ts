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
 * of the three sources used to silently target the owner's production project
 * from every environment — a local or staging build then wrote/read real
 * production data. A missing base is a configuration error and must be named as
 * one, not guessed. The production project id is deliberately absent from this
 * file (comments included), and `noProductionProjectLiteral.test.ts` fails the
 * suite if it — or any other src module — ever names it again.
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
  readonly variable = "VITE_FUNCTIONS_API_URL";

  constructor() {
    super(
      "No Cloud Functions base is configured. Set VITE_FUNCTIONS_API_URL " +
        "(or VITE_PETPOOJA_PROXY_URL, or VITE_FIREBASE_PROJECT_ID) for this build.",
    );
    this.name = "FunctionsBaseNotConfiguredError";
  }
}

const stripTrailingSlashes = (value: string): string => value.replace(/\/+$/, "");

/**
 * Trimmed absolute http(s) URL from an env var, or null when unset/blank.
 * Blank counts as unset (CI exports empty vars; a whitespace-only value used
 * to be truthy and returned as a garbage base). A non-blank value that is not
 * an absolute http(s) URL is a configuration error — fail closed rather than
 * returning a base no request can use. All trailing slashes are stripped (the
 * old single-slash strip left `//` before `/payments`).
 */
function configuredFunctionsUrl(raw: string | undefined): string | null {
  const value = (raw ?? "").trim();
  if (!value) return null;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new FunctionsBaseNotConfiguredError();
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new FunctionsBaseNotConfiguredError();
  }
  return stripTrailingSlashes(value);
}

/** Firebase project ids are letters, digits, and hyphens (no path/host chars). */
const FIREBASE_PROJECT_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/i;

export function defaultFunctionsBase(): string {
  const env = import.meta.env as Record<string, string | undefined>;
  const proxy = configuredFunctionsUrl(env.VITE_PETPOOJA_PROXY_URL);
  if (proxy) return proxy;
  const explicit = configuredFunctionsUrl(env.VITE_FUNCTIONS_API_URL);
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
 * fails closed when the build configured nothing.
 */
export function functionsApiRoot(configuredPaymentsBase = ""): string {
  const configured = configuredPaymentsBase.trim().replace(/\/+$/, "");
  if (!configured) return defaultFunctionsBase();
  if (!configured.endsWith(PAYMENTS_SEGMENT)) return configured;
  const root = configured.slice(0, -PAYMENTS_SEGMENT.length).replace(/\/+$/, "");
  // "/payments" alone strips to an empty root — fall back to the canonical
  // base (which fails closed when nothing is configured) instead of "".
  return root || defaultFunctionsBase();
}
