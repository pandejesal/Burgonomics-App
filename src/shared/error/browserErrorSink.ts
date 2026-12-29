/**
 * Route-context browser error sink.
 *
 * Privacy contract: the best-effort beacon (and the allowlisted logger
 * fallback) carry a NORMALIZED error code and a TEMPLATED route only. The
 * raw `Error.message` routinely embeds Firestore paths (`users/<uid>`),
 * order ids (`ord_…`) and fetch URLs, and the raw route embeds the same —
 * neither may leave the device. There is no `console.*` fallback: a throwing
 * or unavailable beacon degrades to the allowlisted logger, whose `safeLog`
 * serializer drops every non-allowlisted field by construction.
 */
import { appConfig } from "@/core/config/env";
import { functionsApiRoot } from "@/core/config/functionsBase";
import { classifyError } from "@/core/errors/errorClassifier";
import { templateRoutePath } from "@/core/errors/routeTemplate";
import { logger } from "@/core/logging/logger";
import { reportAppError } from "@/lib/error-reporting";
import { isNative } from "@/shared/platform/platform";

/** Backend mount path (`ERROR_REPORT_PATH` in functions) and Hosting rewrite source. */
export const ERROR_REPORT_BEACON_PATH = "/api/error-report";

/** Local WebView / loopback hosts whose relative `/api/error-report` is not Hosting. */
const LOCAL_WEBVIEW_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/**
 * Target URL for the error-report beacon.
 *
 * - Web on a real (non-localhost) https origin and NOT native/capacitor keeps the
 *   relative `/api/error-report` so Firebase Hosting's rewrite
 *   (`/api/error-report` → function `api`) delivers path `/api/error-report`.
 * - Native / Capacitor (`capacitor://`, `https://localhost`, `Capacitor.isNativePlatform()`)
 *   resolves `${functionsApiRoot(...)}/api/error-report` from the configured
 *   Functions base. `functionsApiRoot()` ends in `/api` (the Cloud Function
 *   name); GFE strips that function-name segment, so Express receives
 *   `/api/error-report` — matching `ERROR_REPORT_PATH`.
 * - Returns `null` (never throws, never spams logs) when a native build has no
 *   Functions base configured; the beacon is then skipped silently.
 */
export function resolveErrorReportBeaconUrl(overrides?: {
  protocol?: string;
  hostname?: string;
  native?: boolean;
}): string | null {
  try {
    const loc = typeof window !== "undefined" ? window.location : null;
    const protocol = (overrides?.protocol ?? loc?.protocol ?? "").toLowerCase();
    const hostname = (overrides?.hostname ?? loc?.hostname ?? "").toLowerCase();
    const native = overrides?.native ?? isNative();
    const isCapacitorScheme = protocol === "capacitor:";
    const isLocalOrigin = isCapacitorScheme || LOCAL_WEBVIEW_HOSTNAMES.has(hostname);

    if (!native && !isLocalOrigin && protocol === "https:") {
      return ERROR_REPORT_BEACON_PATH;
    }

    const root = functionsApiRoot(appConfig.integrations.paymentsApiBaseUrl).replace(/\/+$/, "");
    return `${root}${ERROR_REPORT_BEACON_PATH}`;
  } catch {
    return null;
  }
}

export interface BrowserErrorPayload {
  type: "browser_error";
  /** Curated classifier code (e.g. `APP_RENDER_ERR`) — never raw text. */
  code: string;
  /** Route template with identifier segments replaced by `:id`. */
  route: string;
  ts: string;
}

/**
 * Builds the beacon payload for `error` seen at `routeContext`.
 * Pure (no I/O) so redaction is unit-testable without stubbing beacons.
 */
export function buildBrowserErrorPayload(
  error: unknown,
  routeContext: string,
): BrowserErrorPayload {
  const details = classifyError(error);
  return {
    type: "browser_error",
    code: details.errorCode ?? "APP_RENDER_ERR",
    route: templateRoutePath(routeContext),
    ts: new Date().toISOString(),
  };
}

/**
 * Forwards an unhandled browser error to the reporting pipeline with the
 * current route path, then best-effort beacons the redacted payload.
 * Uses `sendBeacon` when available; a failure is logged through the
 * allowlisted logger — never `console.*` with the raw error.
 */
export function reportErrorToSink(error: unknown, routeContext: string): void {
  reportAppError(error, {
    boundary: "window_event_listener",
    routeContext: templateRoutePath(routeContext),
    mechanism: error instanceof PromiseRejectionEvent ? "unhandledrejection" : "onerror",
  });
  try {
    const payload = JSON.stringify(buildBrowserErrorPayload(error, routeContext));
    if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
      const url = resolveErrorReportBeaconUrl();
      if (url) navigator.sendBeacon(url, payload);
    }
  } catch {
    // Last resort is the sanitising logger, not the raw error.
    logger.warn("error-sink.beacon_failed");
  }
}

/**
 * Attaches the `unhandledrejection` + `error` listeners that feed
 * `reportErrorToSink` with the current route path. Returns a cleanup that
 * removes both listeners. Route reads are lazy (per event) so SPA
 * navigations after attach are reported against the path at fire time.
 */
export function attachBrowserErrorSink(
  getRoute: () => string = () => (typeof window !== "undefined" ? window.location.pathname : "/"),
): () => void {
  if (typeof window === "undefined") return () => undefined;

  const handleUnhandledRejection = (event: PromiseRejectionEvent) => {
    const reason = event.reason;
    reportErrorToSink(reason, getRoute());
    logger.error("window.unhandledrejection", reason, {
      message: reason instanceof Error ? reason.message : String(reason),
    });
  };

  const handleWindowError = (event: ErrorEvent) => {
    reportErrorToSink(event.error ?? event.message, getRoute());
    logger.error("window.error", event.error ?? event.message, {
      message: event.message,
    });
  };

  window.addEventListener("unhandledrejection", handleUnhandledRejection);
  window.addEventListener("error", handleWindowError);
  return () => {
    window.removeEventListener("unhandledrejection", handleUnhandledRejection);
    window.removeEventListener("error", handleWindowError);
  };
}
