import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiResult } from "@/core/network/http";
import type { Offer, OfferBundle } from "@/features/offers/models";

const listMock = vi.hoisted(() => vi.fn());
vi.mock("@/features/offers/repositories/OfferRepository", () => ({
  offerRepository: { list: listMock },
}));

import { useOffersStore } from "./offersStore";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function offer(id: string): Offer {
  return {
    id,
    type: "coupon",
    title: id,
    description: id,
    automatic: true,
    discount: { mode: "flat", label: "test" },
    eligibility: {},
    status: "active",
  };
}

function success(id: string, truncated?: boolean): ApiResult<OfferBundle> {
  return {
    success: true,
    data: {
      offers: [offer(id)],
      fetchedAt: new Date().toISOString(),
      refreshIntervalSeconds: 300,
      ...(truncated === undefined ? {} : { truncated }),
    },
  };
}

beforeEach(() => {
  listMock.mockReset();
  useOffersStore.getState().reset();
});

describe("offersStore stale load guard", () => {
  it("drops a slower previous-context success after a newer load wins", async () => {
    const stale = deferred<ApiResult<OfferBundle>>();
    const fresh = deferred<ApiResult<OfferBundle>>();
    listMock.mockReturnValueOnce(stale.promise).mockReturnValueOnce(fresh.promise);

    const staleLoad = useOffersStore.getState().load({ storeId: "store-a" });
    const freshLoad = useOffersStore.getState().load({ storeId: "store-b" });

    fresh.resolve(success("fresh"));
    await freshLoad;
    stale.resolve(success("stale"));
    await staleLoad;

    const state = useOffersStore.getState();
    expect(state.offers.map((o) => o.id)).toEqual(["fresh"]);
    expect(state.contextKey).toBe("store-b::_");
    expect(state.status).toBe("ready");
  });

  it("drops a stale failure so it cannot overwrite a newer success", async () => {
    const stale = deferred<ApiResult<OfferBundle>>();
    const fresh = deferred<ApiResult<OfferBundle>>();
    listMock.mockReturnValueOnce(stale.promise).mockReturnValueOnce(fresh.promise);

    const staleLoad = useOffersStore.getState().load({ storeId: "store-a" });
    const freshLoad = useOffersStore.getState().load({ fulfillment: "delivery" });

    fresh.resolve(success("fresh"));
    await freshLoad;
    stale.resolve({ success: false, error: { code: "X", message: "stale error" } });
    await staleLoad;

    const state = useOffersStore.getState();
    expect(state.status).toBe("ready");
    expect(state.error).toBeNull();
    expect(state.contextKey).toBe("_::delivery");
  });

  it("drops an in-flight response after reset", async () => {
    const pending = deferred<ApiResult<OfferBundle>>();
    listMock.mockReturnValueOnce(pending.promise);

    const load = useOffersStore.getState().load({ storeId: "store-a" });
    useOffersStore.getState().reset();
    pending.resolve(success("stale"));
    await load;

    const state = useOffersStore.getState();
    expect(state.status).toBe("idle");
    expect(state.offers).toEqual([]);
    expect(state.contextKey).toBeNull();
  });
});

describe("offersStore truncation flag (W12-R6-F3)", () => {
  it("mirrors the bundle's truncated flag and clears it on reset", async () => {
    listMock.mockResolvedValueOnce(success("capped", true));

    await useOffersStore.getState().load({});

    expect(useOffersStore.getState().truncated).toBe(true);

    useOffersStore.getState().reset();
    expect(useOffersStore.getState().truncated).toBe(false);
  });
});
