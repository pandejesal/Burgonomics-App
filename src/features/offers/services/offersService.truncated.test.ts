/** @vitest-environment jsdom */
/**
 * W12-R6-F3: `GET /coupons/available` answers `{ coupons, truncated }` when
 * the coupon authority caps the list (COUPON_LIST_LIMIT). The client used to
 * read only `coupons`, so a capped page was indistinguishable from the full
 * set. The bundle now carries the flag for the offers screen to state.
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

const coupon = {
  code: "WELCOME50",
  title: "50 off",
  discountType: "flat",
  value: 50,
  maxDiscount: null,
  minOrder: 199,
  validToMs: null,
};

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("offersService.list truncation flag (W12-R6-F3)", () => {
  it("carries the server's truncated flag onto the bundle", async () => {
    fetchMock.mockResolvedValueOnce(makeResponse(200, { coupons: [coupon], truncated: true }));

    const res = await offersService.list();

    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data.offers.map((o) => o.code)).toEqual(["WELCOME50"]);
    expect(res.data.truncated).toBe(true);
  });

  it("is not truncated when the server omits or clears the flag", async () => {
    fetchMock.mockResolvedValueOnce(makeResponse(200, { coupons: [coupon] }));
    const omitted = await offersService.list();
    expect(omitted.success).toBe(true);
    if (!omitted.success) return;
    expect(omitted.data.truncated).toBe(false);

    fetchMock.mockResolvedValueOnce(makeResponse(200, { coupons: [coupon], truncated: false }));
    const explicitFalse = await offersService.list();
    expect(explicitFalse.success).toBe(true);
    if (!explicitFalse.success) return;
    expect(explicitFalse.data.truncated).toBe(false);
  });
});

describe("offersService.list expiry mapping (R1-P3-2)", () => {
  it("keeps valid epoch-ms expiry and omits malformed, seconds-shaped and absurd values without failing the list", async () => {
    const futureMs = Date.UTC(2030, 0, 1);
    fetchMock.mockResolvedValueOnce(
      makeResponse(200, {
        coupons: [
          { ...coupon, code: "VALID", validToMs: futureMs },
          { ...coupon, code: "GARBAGE", validToMs: "garbage" },
          { ...coupon, code: "SECONDS", validToMs: 1700000000 },
          { ...coupon, code: "ABSURD", validToMs: 1e300 },
        ],
      }),
    );

    const res = await offersService.list();

    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data.offers.map((o) => o.code)).toEqual(["VALID", "GARBAGE", "SECONDS", "ABSURD"]);
    const byCode = new Map(res.data.offers.map((o) => [o.code, o]));
    expect(byCode.get("VALID")?.expiresAt).toBe(new Date(futureMs).toISOString());
    for (const code of ["GARBAGE", "SECONDS", "ABSURD"]) {
      expect(byCode.get(code)).toBeDefined();
      expect(byCode.get(code)?.expiresAt).toBeUndefined();
      expect("expiresAt" in (byCode.get(code) ?? {})).toBe(false);
    }
  });
});
