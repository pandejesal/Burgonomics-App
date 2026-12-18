import { templateRoutePath } from "@/core/errors/routeTemplate";

type AppErrorOptions = {
  mechanism?: "manual" | "onerror" | "unhandledrejection" | "react_error_boundary";
  handled?: boolean;
  severity?: "error" | "warning" | "info";
};

type ErrorTrackerEvents = {
  captureException?: (
    error: unknown,
    context?: Record<string, unknown>,
    options?: AppErrorOptions,
  ) => void;
};

declare global {
  interface Window {
    __errorReporter?: ErrorTrackerEvents;
  }
}

/**
 * Route for a report: an explicit caller context wins, then the raw browser
 * path. Either way it is templated before it leaves the device — a raw
 * `/orders/ord_1/track` carries an order id into the tracker payload.
 */
function reportRoute(context: Record<string, unknown>): string {
  const routeContext = context.routeContext;
  if (typeof routeContext === "string" && routeContext) {
    return templateRoutePath(routeContext);
  }
  const explicitRoute = context.route;
  if (typeof explicitRoute === "string" && explicitRoute) {
    return templateRoutePath(explicitRoute);
  }
  return templateRoutePath(typeof window !== "undefined" ? window.location.pathname : "/");
}

export function reportAppError(error: unknown, context: Record<string, unknown> = {}) {
  if (typeof window === "undefined") return;
  // The raw route inputs are replaced by the templated `route` below: never
  // forward `route`/`routeContext` unredacted through the context spread.
  const { route: _route, routeContext: _routeContext, ...rest } = context;
  window.__errorReporter?.captureException?.(
    error,
    {
      source: "react_error_boundary",
      ...rest,
      route: reportRoute(context),
    },
    {
      mechanism: "react_error_boundary",
      handled: false,
      severity: "error",
    },
  );
}
