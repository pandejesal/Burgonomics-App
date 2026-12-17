/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Store } from "@/features/stores/models/Store";

/**
 * Regression coverage for two store-state defect classes:
 *  1. Null fulfillment: clearing the active store left a stale persisted
 *     `fulfillment` behind, and selecting a store with no current mode was
 *     mislabelled "unsupported" instead of "none".
 *  2. Generation fences: a thrown directory read stranded `status` on
 *     "loading" (and escaped as an unhandled rejection), and overlapping
 *     searches had no fence, so a slow stale failure overwrote a newer
 *     success's cleared global error.
 */

vi.mock("@/features/stores/repositories/StoreRepository", () => ({
  storeRepository: { list: vi.fn(), nearby: vi.fn(), search: vi.fn() },
}));
vi.mock("@/features/stores/hooks/useLocationPermission", () => ({
  readCachedCoords: () => null,
}));
vi.mock("@/features/addresses/state/addressStore", () => ({
  useAddressStore: { getState: () => ({ addresses: [], selectedId: null }) },
  selectSelectedAddress: () => null,
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

const outlet = (id: string): Store => ({
  id,
  name: `Outlet ${id}`,
  address: "",
  city: "",
  area: "",
  lat: 21.15,
  lng: 72.77,
  phone: "",
  imageUrl: null,
  hours: null,
  isOpen: true,
  isBusy: false,
  isRecentlyOpened: false,
  supports: { delivery: true, takeaway: true, dineIn: true },
  etaMinutes: null,
});

const ok = (data: Store[]) => ({ success: true as const, data });
const fail = (message: string) => ({
  success: false as const,
  error: { code: "STORES_UNAVAILABLE", message, retryable: true },
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let store: typeof import("./storeStore").useStoreSelection;
let repo: {
  list: ReturnType<typeof vi.fn>;
  nearby: ReturnType<typeof vi.fn>;
  search: ReturnType<typeof vi.fn>;
};

beforeEach(async () => {
  vi.resetModules();
  localStorage.clear();
  repo = (await import("@/features/stores/repositories/StoreRepository")).storeRepository as any;
  store = (await import("./storeStore")).useStoreSelection;
});

afterEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
});

describe("null fulfillment", () => {
  it("clearing the active store also clears the persisted fulfillment", () => {
    store.setState({
      activeStore: outlet("a"),
      fulfillment: "delivery",
      fulfillmentStatus: "selected",
    });

    store.getState().setActiveStore(null);

    expect(store.getState().activeStore).toBeNull();
    expect(store.getState().fulfillment).toBeNull();
    expect(store.getState().fulfillmentStatus).toBe("none");
  });

  it("selecting a store with no current mode is 'none', not 'unsupported'", () => {
    store.setState({ fulfillment: null, fulfillmentStatus: "none" });

    store.getState().setActiveStore(outlet("a"));

    expect(store.getState().activeStore?.id).toBe("a");
    expect(store.getState().fulfillment).toBeNull();
    expect(store.getState().fulfillmentStatus).toBe("none");
  });
});

describe("generation fences", () => {
  it("a thrown directory read lands in the error state instead of stranding 'loading'", async () => {
    repo.list.mockRejectedValueOnce(new Error("network down"));

    await store.getState().loadStores();

    expect(store.getState().status).toBe("error");
    expect(store.getState().error).toBe("network down");
  });

  it("a stale thrown read cannot overwrite a newer successful list", async () => {
    const older = deferred<ReturnType<typeof ok>>();
    repo.list.mockReturnValueOnce(older.promise).mockResolvedValueOnce(ok([outlet("new")]));

    const first = store.getState().loadStores();
    await store.getState().loadStores();
    older.reject(new Error("stale failure"));
    await first;

    expect(store.getState().status).toBe("ready");
    expect(store.getState().stores.map((s) => s.id)).toEqual(["new"]);
    expect(store.getState().error).toBeNull();
  });

  it("a slow stale search failure cannot republish the global error after a newer success", async () => {
    const older = deferred<ReturnType<typeof fail>>();
    repo.search.mockReturnValueOnce(older.promise).mockResolvedValueOnce(ok([outlet("a")]));

    const staleSearch = store.getState().searchStores("old query");
    const fresh = await store.getState().searchStores("new query");
    expect(fresh).toEqual({ status: "ok", stores: [outlet("a")] });
    expect(store.getState().error).toBeNull();

    older.resolve(fail("stale search failed"));
    await staleSearch;

    expect(store.getState().error).toBeNull();
  });

  it("a thrown search resolves to an error result and publishes it when newest", async () => {
    repo.search.mockRejectedValueOnce(new Error("search exploded"));

    const result = await store.getState().searchStores("query");

    expect(result).toEqual({ status: "error", error: "search exploded" });
    expect(store.getState().error).toBe("search exploded");
  });
});
