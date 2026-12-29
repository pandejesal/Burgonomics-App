/** @vitest-environment jsdom */
/**
 * Transient coupon-authority statuses must be marked retryable by the transport:
 *  - HTTP 429 (throttle) on /coupons/quote and /coupons/available;
 *  - HTTP 503 COUPON_USAGE_UNAVAILABLE on /coupons/quote.
 * AUTH_REQUIRED (surviving 401/403) stays non-retryable at the transport so the
 * UI asks for sign-in — while still never deleting an applied coupon.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  getIdToken: vi.fn(async (_force?: boolean) => "live-token"),
}));

vi.mock("@/core/config/firebase", () => ({
  auth: { currentUser: { getIdToken: fixture.getIdToken } },
  getAppCheckToken: async () => null,
}));

import { offersService } from "./offersService";

const fetchMock = vi.fn();

const makeResponse = (status: number, body: unknown): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    statusText: "",
    text: async () => JSON.stringify(body),
    headers: { get: () => null },
  }) as unknown as Response;

const quoteInput = {
  code: "SAVE10",
  lines: [{ productId: "prod_1", quantity: 1 }],
};

beforeEach(() => {
  fetchMock.mockReset();
  fixture.getIdToken.mockClear();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("offersService retryable mapping for throttles and coupon-authority outages", () => {
  it("maps HTTP 429 on coupon quote to a retryable failure", async () => {
    fetchMock.mockResolvedValueOnce(
      makeResponse(429, { reason: "RATE_LIMITED", message: "Too many requests" }),
    );

    const res = await offersService.quote(quoteInput);

    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error.retryable).toBe(true);
    expect(res.error.code).toBe("RATE_LIMITED");
  });

  it("maps HTTP 429 with no server code on coupon quote to a retryable failure", async () => {
    fetchMock.mockResolvedValueOnce(makeResponse(429, {}));

    const res = await offersService.quote(quoteInput);

    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error.retryable).toBe(true);
  });

  it("maps HTTP 429 on offers list to a retryable failure", async () => {
    fetchMock.mockResolvedValueOnce(makeResponse(429, { error: "Slow down" }));

    const res = await offersService.list();

    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error.retryable).toBe(true);
  });

  it("maps HTTP 503 COUPON_USAGE_UNAVAILABLE on coupon quote to retryable", async () => {
    fetchMock.mockResolvedValueOnce(
      makeResponse(503, {
        reason: "COUPON_USAGE_UNAVAILABLE",
        message: "Coupon service temporarily unavailable",
      }),
    );

    const res = await offersService.quote(quoteInput);

    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error.code).toBe("COUPON_USAGE_UNAVAILABLE");
    expect(res.error.retryable).toBe(true);
  });

  it("still maps a surviving 401 to non-retryable AUTH_REQUIRED at transport", async () => {
    // No live user token rotation happens when currentUser has the same token?
    // fixture.getIdToken returns a token for both calls, so mock 401 twice.
    fetchMock
      .mockResolvedValueOnce(makeResponse(401, { error: "Unauthorized" }))
      .mockResolvedValueOnce(makeResponse(401, { error: "Unauthorized" }));

    const res = await offersService.quote(quoteInput);

    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error.code).toBe("AUTH_REQUIRED");
    expect(res.error.retryable).toBe(false);
  });
});
