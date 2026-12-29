/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  getIdToken: vi.fn(async (_force?: boolean) => "live-recheck-token"),
  currentUser: { uid: "user_recheck_1" } as { uid: string } | null,
}));

vi.mock("@/core/config/firebase", () => ({
  auth: {
    get currentUser() {
      return fixture.currentUser
        ? { uid: fixture.currentUser.uid, getIdToken: fixture.getIdToken }
        : null;
    },
  },
  getAppCheckToken: async () => null,
}));

import { paymentsService } from "./paymentsService";

const fetchMock = vi.fn();

const makeResponse = (status: number, body: unknown): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    statusText: "",
    text: async () => JSON.stringify(body),
    headers: { get: () => null },
  }) as unknown as Response;

describe("paymentsService.recheckPaymentStatus — POST /payments/recheckPayment contract", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    fixture.getIdToken = vi.fn(async (_force?: boolean) => "live-recheck-token");
    fixture.currentUser = { uid: "user_recheck_1" };
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(["paid", "pending", "uncaptured"] as const)(
    "posts the INTERNAL orderId with bearer auth and returns typed outcome '%s'",
    async (outcome) => {
      fetchMock.mockResolvedValueOnce(
        makeResponse(200, { outcome, orderId: "ord_internal_recheck_1" }),
      );

      const res = await paymentsService.recheckPaymentStatus({ orderId: "ord_internal_recheck_1" });

      expect(res).toEqual({
        success: true,
        data: { outcome, orderId: "ord_internal_recheck_1" },
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toMatch(/\/payments\/recheckPayment$|\/recheckPayment$/);
      expect(url.endsWith("/recheckPayment")).toBe(true);
      expect(init.method).toBe("POST");
      expect(JSON.parse(String(init.body))).toEqual({ orderId: "ord_internal_recheck_1" });
      expect((init.headers as Record<string, string>).Authorization).toBe(
        "Bearer live-recheck-token",
      );
    },
  );

  it("surfaces non-2xx server refusals as ApiResult failures (retryable on 503)", async () => {
    fetchMock.mockResolvedValueOnce(
      makeResponse(503, { code: "GATEWAY_UNAVAILABLE", error: "Razorpay timed out" }),
    );

    const res = await paymentsService.recheckPaymentStatus({ orderId: "ord_internal_recheck_1" });

    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.error.code).toBe("GATEWAY_UNAVAILABLE");
      expect(res.error.retryable).toBe(true);
    }
  });

  it("surfaces non-2xx non-transient refusals as non-retryable failures", async () => {
    fetchMock.mockResolvedValueOnce(
      makeResponse(403, { code: "FORBIDDEN", error: "Not your order" }),
    );

    const res = await paymentsService.recheckPaymentStatus({ orderId: "ord_internal_recheck_1" });

    expect(res).toEqual({
      success: false,
      error: { code: "FORBIDDEN", message: "Not your order", retryable: false },
    });
  });

  it("treats a malformed 200 body (unknown outcome or missing orderId) as failure, never uncaptured", async () => {
    fetchMock
      .mockResolvedValueOnce(makeResponse(200, { outcome: "refunded", orderId: "ord_1" }))
      .mockResolvedValueOnce(makeResponse(200, { outcome: "uncaptured" }));

    const first = await paymentsService.recheckPaymentStatus({ orderId: "ord_1" });
    const second = await paymentsService.recheckPaymentStatus({ orderId: "ord_1" });

    expect(first.success).toBe(false);
    expect(second.success).toBe(false);
  });

  it("maps network/timeout exceptions to a retryable failure", async () => {
    fetchMock.mockRejectedValueOnce(new Error("socket closed"));

    const res = await paymentsService.recheckPaymentStatus({ orderId: "ord_internal_recheck_1" });

    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.error.code).toBe("PAYMENT_RECHECK_FAILED");
      expect(res.error.retryable).toBe(true);
    }
  });

  it("refuses a blank orderId without making a network request", async () => {
    const res = await paymentsService.recheckPaymentStatus({ orderId: "   " });

    expect(res.success).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
