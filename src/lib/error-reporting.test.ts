/** @vitest-environment jsdom */
/**
 * W11-R1-F2 — the error reporter used to carry the RAW window pathname
 * (`/orders/ord_1/track`) into the tracker context. Diagnostics keep the
 * route's shape but never its identifiers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { reportAppError } from "./error-reporting";

const captureException = vi.fn();

beforeEach(() => {
  captureException.mockReset();
  window.__errorReporter = { captureException };
  window.history.replaceState(null, "", "/");
});

afterEach(() => {
  delete window.__errorReporter;
  window.history.replaceState(null, "", "/");
});

const reportedContext = () => captureException.mock.calls[0]?.[1] as Record<string, unknown>;

describe("reportAppError route redaction", () => {
  it("templates the raw pathname instead of sending identifiers", () => {
    window.history.replaceState(null, "", "/orders/ord_1/track");

    reportAppError(new Error("boom"), { boundary: "test" });

    expect(reportedContext().route).toBe("/orders/:id/track");
    expect(JSON.stringify(reportedContext())).not.toContain("ord_1");
  });

  it("uses an explicit routeContext (already templated by the browser sink)", () => {
    window.history.replaceState(null, "", "/checkout/some_secret_path");

    reportAppError(new Error("boom"), { routeContext: "/orders/ord_2/track" });

    expect(reportedContext().route).toBe("/orders/:id/track");
    expect(JSON.stringify(reportedContext())).not.toContain("ord_2");
  });

  it("templates an explicit route override too", () => {
    reportAppError(new Error("boom"), { route: "/users/u1" });

    expect(reportedContext().route).toBe("/users/:id");
    expect(JSON.stringify(reportedContext())).not.toContain("u1");
  });

  it("does nothing without a reporter", () => {
    delete window.__errorReporter;
    expect(() => reportAppError(new Error("boom"))).not.toThrow();
  });
});
