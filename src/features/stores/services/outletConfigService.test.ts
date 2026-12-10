import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearOutletConfigCache,
  getCheckoutConfig,
  getMenuScope,
  parseCheckoutConfig,
  parseMenuScope,
  resolveBranchId,
  type OutletConfigTransport,
} from "./outletConfigService";

/**
 * OutletConfigService contract: the customer app resolves outlet links from
 * `GET /stores/:storeId/menu-scope` and `GET /stores/:storeId/checkout-config`
 * — never from the storefront document. Successes cache per store; a 404
 * STORE_NOT_LINKED is permanent, a 503 is retryable, and neither is cached.
 */

function transport(impl: (url: string) => Promise<{ data: unknown }>): OutletConfigTransport & {
  urls: string[];
} {
  const urls: string[] = [];
  return {
    urls,
    get: async (url: string) => {
      urls.push(url);
      return impl(url);
    },
  };
}

function httpError(status: number, code?: string): Error {
  return Object.assign(new Error(`HTTP ${status}`), {
    status,
    response: { data: code ? { code } : {} },
  });
}

beforeEach(() => {
  clearOutletConfigCache();
});

describe("parseMenuScope / parseCheckoutConfig", () => {
  it("accepts a usable restId and rejects garbage", () => {
    expect(parseMenuScope({ restId: " rest_1 " })).toEqual({ restId: "rest_1" });
    expect(parseMenuScope({ restId: "" })).toBeNull();
    expect(parseMenuScope({})).toBeNull();
    expect(parseMenuScope(null)).toBeNull();
  });

  it("keeps checkout-config fields tri-state instead of inventing defaults", () => {
    const parsed = parseCheckoutConfig({
      branchId: "branch_1",
      acceptsOnline: false,
      pricing: { gstRate: 0.05, deliveryFeeFlat: "40", bogus: 1 },
      deliveryFee: 35,
      etaMinutes: "25",
      supports: { delivery: true },
      isOpen: true,
      status: "OPEN",
    });
    expect(parsed).toMatchObject({
      branchId: "branch_1",
      acceptsOnline: false,
      deliveryFee: 35,
      etaMinutes: 25,
      supports: { delivery: true, takeaway: false, dineIn: false },
      isOpen: true,
      status: "OPEN",
      storeStatusOverride: false,
    });
    expect(parsed?.pricing).toEqual({ gstRate: 0.05, deliveryFeeFlat: 40 });
    expect(parsed?.minPrepMinutes).toBeNull();
    expect(parseCheckoutConfig("nope")).toBeNull();
  });
});

describe("getMenuScope", () => {
  it("fetches by store id, encodes the id, and caches the success", async () => {
    const fake = transport(async () => ({ data: { restId: "rest_9" } }));

    const first = await getMenuScope("store 9", { transport: fake });
    const second = await getMenuScope("store 9", { transport: fake });

    expect(first).toEqual({ success: true, data: { restId: "rest_9" } });
    expect(second).toEqual(first);
    expect(fake.urls).toHaveLength(1);
    expect(fake.urls[0]).toContain("/stores/store%209/menu-scope");
  });

  it("maps 404 STORE_NOT_LINKED to a permanent refusal and does not cache it", async () => {
    const fake = transport(async () => {
      throw httpError(404, "STORE_NOT_LINKED");
    });

    const first = await getMenuScope("store_unlinked", { transport: fake });
    const second = await getMenuScope("store_unlinked", { transport: fake });

    expect(first.success).toBe(false);
    if (!first.success) {
      expect(first.error.code).toBe("STORE_NOT_LINKED");
      expect(first.error.retryable).toBe(false);
    }
    expect(second.success).toBe(false);
    expect(fake.urls).toHaveLength(2);
  });

  it("maps 503 to a retryable unavailable failure", async () => {
    const fake = transport(async () => {
      throw httpError(503);
    });

    const result = await getMenuScope("store_down", { transport: fake });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe("OUTLET_CONFIG_UNAVAILABLE");
      expect(result.error.retryable).toBe(true);
      expect(result.error.message).toContain("try again");
    }
  });
});

describe("getCheckoutConfig / resolveBranchId", () => {
  it("caches the config and resolves the branch link from it", async () => {
    const fake = transport(async () => ({
      data: { branchId: "branch_7", acceptsOnline: true, deliveryFee: 0 },
    }));

    await getCheckoutConfig("store_7", { transport: fake });
    const branchId = await resolveBranchId("store_7", { transport: fake });

    expect(branchId).toBe("branch_7");
    expect(fake.urls).toHaveLength(1);
    expect(fake.urls[0]).toContain("/stores/store_7/checkout-config");
  });

  it("resolves null (never invents) when the endpoint is unavailable", async () => {
    const fake = transport(async () => {
      throw httpError(503);
    });

    await expect(resolveBranchId("store_down", { transport: fake })).resolves.toBeNull();
    await expect(resolveBranchId(null, { transport: fake })).resolves.toBeNull();
  });
});
