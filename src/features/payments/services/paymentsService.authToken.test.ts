/** @vitest-environment jsdom */
/**
 * W4-R1-F1 — payment calls must authenticate with the LIVE Firebase ID token.
 *
 * The transport used to read the token COPIED into secureStorage at sign-in.
 * That copy expires after ~1h and is never refreshed in a long session, so a
 * checkout started later sent a dead bearer token and the backend answered 401.
 *
 * Contract pinned here:
 *  - the live `auth.currentUser.getIdToken()` token is what rides in the
 *    Authorization header, even when a stale stored copy exists;
 *  - a 401 triggers EXACTLY ONE forced refresh (`getIdToken(true)`) and one
 *    replay of the same request;
 *  - with no live user the stored copy is the fallback (nothing can rotate).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  getIdToken: vi.fn(async (_force?: boolean) => "live-token"),
  currentUser: null as { uid?: string; getIdToken: (force?: boolean) => Promise<string> } | null,
}));

vi.mock("@/core/config/firebase", () => ({
  auth: {
    get currentUser() {
      return fixture.currentUser;
    },
  },
  getAppCheckToken: async () => null,
}));

import { paymentsService } from "./paymentsService";
import { secureStorage, SECURE_KEYS } from "@/core/storage/secureStorage";

const fetchMock = vi.fn();

const makeResponse = (status: number, body: unknown): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    statusText: "",
    text: async () => JSON.stringify(body),
    headers: { get: () => null },
  }) as unknown as Response;

const createdOrder = { razorpayOrderId: "order_live_1", amountPaise: 19900, keyId: "rzp_test" };

const VALID_INPUT = {
  amount: 199,
  currency: "INR" as const,
  receipt: "rcpt_auth_1",
  storeId: "store_1",
  fulfillment: "takeaway",
  orderType: "takeaway" as const,
  orderId: "ord_internal_auth_1",
};

const STALE_STORED_TOKEN = "stored-stale-token";

const authorizationOf = (callIndex: number): string | undefined => {
  const init = fetchMock.mock.calls[callIndex]?.[1] as RequestInit | undefined;
  return (init?.headers as Record<string, string> | undefined)?.Authorization;
};

describe("paymentsService — live Firebase ID token (W4-R1-F1)", () => {
  beforeEach(async () => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    fixture.getIdToken = vi.fn(async (_force?: boolean) => "live-fresh-token");
    fixture.currentUser = { getIdToken: fixture.getIdToken };
    await secureStorage.set(SECURE_KEYS.ACCESS_TOKEN, STALE_STORED_TOKEN);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await secureStorage.remove(SECURE_KEYS.ACCESS_TOKEN);
  });

  it("sends the live currentUser token, not the stale stored copy", async () => {
    fetchMock.mockResolvedValueOnce(makeResponse(200, createdOrder));

    const res = await paymentsService.createOrder(VALID_INPUT);

    expect(res.success).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(authorizationOf(0)).toBe("Bearer live-fresh-token");
    expect(authorizationOf(0)).not.toContain(STALE_STORED_TOKEN);
    // The live read is not a forced refresh.
    expect(fixture.getIdToken).toHaveBeenCalledWith(false);
  });

  it("retries exactly once with a forced refresh after a 401", async () => {
    fixture.getIdToken = vi.fn(async (force?: boolean) =>
      force ? "rotated-token" : "expired-token",
    );
    fixture.currentUser = { getIdToken: fixture.getIdToken };
    fetchMock
      .mockResolvedValueOnce(makeResponse(401, { error: "Unauthorized" }))
      .mockResolvedValueOnce(makeResponse(200, createdOrder));

    const res = await paymentsService.createOrder(VALID_INPUT);

    expect(res.success).toBe(true);
    // Original request + exactly one replay.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(authorizationOf(0)).toBe("Bearer expired-token");
    expect(authorizationOf(1)).toBe("Bearer rotated-token");
    // Exactly one forced refresh.
    expect(fixture.getIdToken.mock.calls.filter(([force]) => force === true)).toHaveLength(1);
  });

  it("does not loop: a second 401 after the refresh fails with the server's 401", async () => {
    fixture.getIdToken = vi.fn(async (force?: boolean) =>
      force ? "rotated-token" : "expired-token",
    );
    fixture.currentUser = { getIdToken: fixture.getIdToken };
    fetchMock
      .mockResolvedValueOnce(makeResponse(401, { error: "Unauthorized" }))
      .mockResolvedValueOnce(makeResponse(401, { error: "Unauthorized" }))
      .mockResolvedValueOnce(makeResponse(200, createdOrder));

    const res = await paymentsService.createOrder(VALID_INPUT);

    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.error.retryable).toBe(false);
      expect(res.error.message).toContain("Unauthorized");
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fixture.getIdToken.mock.calls.filter(([force]) => force === true)).toHaveLength(1);
  });

  it("falls back to the stored copy when no live user exists (and cannot refresh)", async () => {
    fixture.currentUser = null;
    fetchMock.mockResolvedValueOnce(makeResponse(200, createdOrder));

    const res = await paymentsService.createOrder(VALID_INPUT);

    expect(res.success).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(authorizationOf(0)).toBe(`Bearer ${STALE_STORED_TOKEN}`);
  });

  it("does not borrow the stored copy when expectedUid is pinned but the live session is gone", async () => {
    fixture.currentUser = null;
    fetchMock.mockResolvedValueOnce(makeResponse(401, { error: "Unauthorized" }));

    const res = await paymentsService.createOrder(VALID_INPUT, { expectedUid: "uid_a" });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    // The stored copy can belong to the previous account: with a pin, send no
    // Authorization at all and let the server's 401 stand.
    expect(authorizationOf(0)).toBeUndefined();
    expect(res.success).toBe(false);
  });

  it("refuses the 401 replay when the live account changed during the refresh", async () => {
    fixture.getIdToken = vi.fn(async (force?: boolean) => {
      if (force) {
        // Simulate a cross-tab account switch inside the refresh window.
        fixture.currentUser = { uid: "uid_b", getIdToken: fixture.getIdToken };
        return "rotated-for-b";
      }
      return "token-for-a";
    });
    fixture.currentUser = { uid: "uid_a", getIdToken: fixture.getIdToken };
    fetchMock.mockResolvedValueOnce(makeResponse(401, { error: "Unauthorized" }));

    const res = await paymentsService.createOrder(VALID_INPUT, { expectedUid: "uid_a" });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.error.code).toBe("AUTH_CHANGED");
      expect(res.error.retryable).toBe(false);
    }
  });

  it("replays once on 401 for verifyPayment too", async () => {
    fixture.getIdToken = vi.fn(async (force?: boolean) =>
      force ? "rotated-token" : "expired-token",
    );
    fixture.currentUser = { getIdToken: fixture.getIdToken };
    fetchMock
      .mockResolvedValueOnce(makeResponse(401, { error: "Unauthorized" }))
      .mockResolvedValueOnce(
        makeResponse(200, {
          success: true,
          confirmedOrderId: "ord_internal_auth_1",
          paymentId: "pay_auth_1",
        }),
      );

    const res = await paymentsService.verify({
      orderId: "order_live_1",
      paymentId: "pay_auth_1",
      signature: "sig_auth_1",
      method: "upi",
      internalOrderId: "ord_internal_auth_1",
    });

    expect(res.success).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(authorizationOf(0)).toBe("Bearer expired-token");
    expect(authorizationOf(1)).toBe("Bearer rotated-token");
    expect(fixture.getIdToken.mock.calls.filter(([force]) => force === true)).toHaveLength(1);
  });

  it("refuses createOrder and verify before fetch when live SDK uid mismatches expectedUid", async () => {
    fixture.currentUser = { uid: "uid_b", getIdToken: fixture.getIdToken };

    const createRes = await paymentsService.createOrder(VALID_INPUT, { expectedUid: "uid_a" });
    expect(createRes.success).toBe(false);
    if (!createRes.success) {
      expect(createRes.error.code).toBe("AUTH_CHANGED");
      expect(createRes.error.retryable).toBe(false);
    }

    const verifyRes = await paymentsService.verify(
      {
        orderId: "order_live_1",
        paymentId: "pay_auth_1",
        signature: "sig_auth_1",
        method: "upi",
        internalOrderId: "ord_internal_auth_1",
      },
      { expectedUid: "uid_a" },
    );
    expect(verifyRes.success).toBe(false);
    if (!verifyRes.success) {
      expect(verifyRes.error.code).toBe("AUTH_CHANGED");
      expect(verifyRes.error.retryable).toBe(false);
    }

    expect(fetchMock).not.toHaveBeenCalled();
  });
});
