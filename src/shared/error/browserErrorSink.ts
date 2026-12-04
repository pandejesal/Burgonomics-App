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
import { classifyError } from "@/core/errors/errorClassifier";
import { templateRoutePath } from "@/core/errors/routeTemplate";
import { logger } from "@/core/logging/logger";
import { reportAppError } from "@/lib/error-reporting";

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
      navigator.sendBeacon("/api/error-report", payload);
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
