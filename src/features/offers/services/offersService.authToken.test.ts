/** @vitest-environment jsdom */
/**
 * W4-R1-F1 — the coupon authority client must authenticate with the LIVE
 * Firebase ID token.
 *
 * Coupon calls used to send the token COPIED into secureStorage at sign-in,
 * which expires after ~1h and is never rotated during a long session, so the
 * list/quote path started answering 401 mid-session.
 *
 * Contract pinned here:
 *  - the live `auth.currentUser.getIdToken()` token rides in the Authorization
 *    header even when a stale stored copy exists;
 *  - a 401 triggers EXACTLY ONE forced refresh (`getIdToken(true)`) and one
 *    replay of the same request;
 *  - a 401/403 that survives that replay is a NON-retryable `AUTH_REQUIRED`
 *    (sign in again), never the retryable generic outage (W5-R1-F7);
 *  - with no live user the stored copy is the fallback (nothing can rotate).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  getIdToken: vi.fn(async (_force?: boolean) => "live-token"),
  currentUser: null as { getIdToken: (force?: boolean) => Promise<string> } | null,
}));

vi.mock("@/core/config/firebase", () => ({
  auth: {
    get currentUser() {
      return fixture.currentUser;
    },
  },
  getAppCheckToken: async () => null,
}));

import { offersService } from "./offersService";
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

const STALE_STORED_TOKEN = "stored-stale-token";

const couponList = {
  coupons: [
    {
      code: "WELCOME50",
      title: "50 off",
      discountType: "flat",
      value: 50,
      maxDiscount: null,
      minOrder: 199,
      validToMs: null,
    },
  ],
};

const authorizationOf = (callIndex: number): string | undefined => {
  const init = fetchMock.mock.calls[callIndex]?.[1] as RequestInit | undefined;
  return (init?.headers as Record<string, string> | undefined)?.Authorization;
};

describe("offersService — live Firebase ID token (W4-R1-F1)", () => {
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
    fetchMock.mockResolvedValueOnce(makeResponse(200, couponList));

    const res = await offersService.list({ storeId: "store_1" });

    expect(res.success).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(authorizationOf(0)).toBe("Bearer live-fresh-token");
    expect(authorizationOf(0)).not.toContain(STALE_STORED_TOKEN);
    expect(fixture.getIdToken).toHaveBeenCalledWith(false);
  });

  it("sends only the quote fields the server schema accepts (no fulfillment)", async () => {
    fetchMock.mockResolvedValueOnce(
      makeResponse(200, {
        valid: true,
        code: "WELCOME50",
        title: "50 off",
        discount: 50,
        subtotal: 250,
        totalAfterDiscount: 200,
        message: "Coupon applied.",
        reason: "OK",
      }),
    );

    const res = await offersService.quote({
      code: "WELCOME50",
      storeId: "store_1",
      lines: [{ productId: "prod_1", quantity: 1 }],
    });

    expect(res.success).toBe(true);
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    const body = JSON.parse(String(init.body));
    expect(body).toMatchObject({ code: "WELCOME50", storeId: "store_1" });
    expect(body).not.toHaveProperty("fulfillment");
    expect(body).not.toHaveProperty("orderType");
  });

  it("retries exactly once with a forced refresh after a 401", async () => {
    fixture.getIdToken = vi.fn(async (force?: boolean) =>
      force ? "rotated-token" : "expired-token",
    );
    fixture.currentUser = { getIdToken: fixture.getIdToken };
    fetchMock
      .mockResolvedValueOnce(makeResponse(401, { error: "Unauthorized" }))
      .mockResolvedValueOnce(makeResponse(200, couponList));

    const res = await offersService.list();

    expect(res.success).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(authorizationOf(0)).toBe("Bearer expired-token");
    expect(authorizationOf(1)).toBe("Bearer rotated-token");
    expect(fixture.getIdToken.mock.calls.filter(([force]) => force === true)).toHaveLength(1);
  });

  it("does not loop: a second 401 after the refresh is a non-retryable auth failure (W5-R1-F7)", async () => {
    fixture.getIdToken = vi.fn(async (force?: boolean) =>
      force ? "rotated-token" : "expired-token",
    );
    fixture.currentUser = { getIdToken: fixture.getIdToken };
    fetchMock
      .mockResolvedValueOnce(makeResponse(401, { error: "Unauthorized" }))
      .mockResolvedValueOnce(makeResponse(401, { error: "Unauthorized" }))
      .mockResolvedValueOnce(makeResponse(200, couponList));

    const res = await offersService.list();

    expect(res.success).toBe(false);
    if (res.success) return;
    // A rejected refresh means the session is gone: retrying the same call
    // cannot succeed, so this is AUTH_REQUIRED with sign-in copy — not the
    // retryable generic OUTAGE the old code reported.
    expect(res.error.code).toBe("AUTH_REQUIRED");
    expect(res.error.retryable).toBe(false);
    expect(res.error.message).toMatch(/sign in again/i);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fixture.getIdToken.mock.calls.filter(([force]) => force === true)).toHaveLength(1);
  });

  it("treats a 403 on the coupon list as a non-retryable auth refusal too", async () => {
    fixture.currentUser = null;
    fetchMock.mockResolvedValueOnce(makeResponse(403, { error: "Forbidden" }));

    const res = await offersService.list();

    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error.code).toBe("AUTH_REQUIRED");
    expect(res.error.retryable).toBe(false);
  });

  it("maps a 403 on coupon quote to AUTH_REQUIRED instead of an invalid coupon", async () => {
    fixture.currentUser = null;
    fetchMock.mockResolvedValueOnce(makeResponse(403, { error: "Forbidden" }));

    const res = await offersService.quote({
      code: "WELCOME50",
      lines: [{ productId: "prod_1", quantity: 1 }],
    });

    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error.code).toBe("AUTH_REQUIRED");
    expect(res.error.retryable).toBe(false);
    expect(res.error.message).toMatch(/sign in again/i);
  });

  it("falls back to the stored copy when no live user exists (and cannot refresh)", async () => {
    fixture.currentUser = null;
    fetchMock.mockResolvedValueOnce(makeResponse(200, couponList));

    const res = await offersService.list();

    expect(res.success).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(authorizationOf(0)).toBe(`Bearer ${STALE_STORED_TOKEN}`);
  });

  it("replays a coupon quote once on 401 as well", async () => {
    fixture.getIdToken = vi.fn(async (force?: boolean) =>
      force ? "rotated-token" : "expired-token",
    );
    fixture.currentUser = { getIdToken: fixture.getIdToken };
    fetchMock
      .mockResolvedValueOnce(makeResponse(401, { error: "Unauthorized" }))
      .mockResolvedValueOnce(
        makeResponse(200, {
          valid: true,
          code: "WELCOME50",
          title: "50 off",
          discount: 50,
          subtotal: 250,
          totalAfterDiscount: 200,
          message: "Coupon applied.",
          reason: "OK",
        }),
      );

    const res = await offersService.quote({
      code: "WELCOME50",
      lines: [{ productId: "prod_1", quantity: 1 }],
    });

    expect(res.success).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(authorizationOf(1)).toBe("Bearer rotated-token");
    expect(fixture.getIdToken.mock.calls.filter(([force]) => force === true)).toHaveLength(1);
  });
});
