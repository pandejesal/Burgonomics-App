import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Cache race: a cold fetch that started before a live 86/price snapshot
 * invalidated the cache must not repopulate it with pre-invalidation data,
 * and concurrent cold reads must share one in-flight Firestore scan.
 */

const firestore = vi.hoisted(() => ({
  getDoc: vi.fn(),
  getDocs: vi.fn(),
  doc: vi.fn(),
  collection: vi.fn(),
  query: vi.fn(),
  where: vi.fn(),
  limit: vi.fn(),
  onSnapshot: vi.fn(),
}));
vi.mock("firebase/firestore", () => firestore);
vi.mock("@/core/config/firebase", () => ({ db: {} }));

const outlet = vi.hoisted(() => ({ getMenuScope: vi.fn() }));
vi.mock("@/features/stores/services/outletConfigService", () => ({
  STORE_NOT_LINKED_CODE: "STORE_NOT_LINKED",
  outletConfigService: {
    getMenuScope: outlet.getMenuScope,
    getCheckoutConfig: vi.fn(async () => ({
      success: false,
      error: { code: "OUTLET_CONFIG_UNAVAILABLE", message: "down", retryable: true },
    })),
    resolveBranchId: vi.fn(async () => null),
    clearCache: vi.fn(),
  },
}));

import { invalidateMenuCache, menuService } from "./menuService";

let sequence = 0;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function snapshotOf(rows: Array<{ id: string; data: Record<string, unknown> }>) {
  const docs = rows.map((row) => ({ id: row.id, data: () => row.data }));
  return { docs, forEach: (visit: (d: (typeof docs)[number]) => void) => docs.forEach(visit) };
}

function row(restId: string, inStock: boolean) {
  return {
    id: "p1",
    data: { restId, name: "Burger", price: 100, categoryId: "burgers", inStock },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  invalidateMenuCache();
  sequence += 1;
  firestore.doc.mockImplementation((_db: unknown, collection: string, id: string) => ({
    collection,
    id,
  }));
  firestore.collection.mockImplementation((_db: unknown, name: string) => ({ collection: name }));
  firestore.where.mockImplementation((field: string, op: string, value: unknown) => ({
    field,
    op,
    value,
  }));
  firestore.query.mockImplementation((base: unknown, ...constraints: unknown[]) => ({
    ...(base as object),
    constraints,
  }));
  firestore.getDoc.mockImplementation(async () => ({
    exists: () => true,
    data: () => ({ name: "No link" }),
  }));
});

function setupScope(restId: string) {
  const storeId = `race-store-${sequence}-${restId}`;
  outlet.getMenuScope.mockResolvedValue({ success: true, data: { restId } });
  return storeId;
}

describe("menuService products cache race", () => {
  it("does not repopulate the cache when a live invalidation lands mid-fetch (global)", async () => {
    const restId = `race-rest-global-${sequence}`;
    const storeId = setupScope(restId);
    const stale = deferred<ReturnType<typeof snapshotOf>>();
    firestore.getDocs
      .mockImplementationOnce(() => stale.promise)
      .mockResolvedValue(snapshotOf([row(restId, false)]));

    const first = menuService.listHomeCatalog(storeId);
    await vi.waitFor(() => expect(firestore.getDocs).toHaveBeenCalledTimes(1));

    // Live 86 snapshot clears the cache (menuStore calls this with no arg).
    invalidateMenuCache();
    stale.resolve(snapshotOf([row(restId, true)]));
    await first;

    // Next read must refetch and see the 86, not the repopulated stale list.
    const second = await menuService.listHomeCatalog(storeId);
    expect(firestore.getDocs).toHaveBeenCalledTimes(2);
    expect(second.success).toBe(true);
    if (second.success) expect(second.data.products[0].inStock).toBe(false);
  });

  it("does not repopulate the cache after a per-key invalidation mid-fetch", async () => {
    const restId = `race-rest-key-${sequence}`;
    const storeId = setupScope(restId);
    const stale = deferred<ReturnType<typeof snapshotOf>>();
    firestore.getDocs
      .mockImplementationOnce(() => stale.promise)
      .mockResolvedValue(snapshotOf([row(restId, false)]));

    const first = menuService.listHomeCatalog(storeId);
    await vi.waitFor(() => expect(firestore.getDocs).toHaveBeenCalledTimes(1));

    invalidateMenuCache(restId);
    stale.resolve(snapshotOf([row(restId, true)]));
    await first;

    const second = await menuService.listHomeCatalog(storeId);
    expect(firestore.getDocs).toHaveBeenCalledTimes(2);
    expect(second.success).toBe(true);
    if (second.success) expect(second.data.products[0].inStock).toBe(false);
  });

  it("dedupes concurrent cold fetches into one Firestore scan", async () => {
    const restId = `race-rest-dedupe-${sequence}`;
    const storeId = setupScope(restId);
    const pending = deferred<ReturnType<typeof snapshotOf>>();
    firestore.getDocs.mockImplementation(() => pending.promise);

    const first = menuService.listHomeCatalog(storeId);
    const second = menuService.listHomeCatalog(storeId);
    await vi.waitFor(() => expect(firestore.getDocs).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 0));

    pending.resolve(snapshotOf([row(restId, true)]));
    const [a, b] = await Promise.all([first, second]);

    expect(firestore.getDocs).toHaveBeenCalledTimes(1);
    expect(a.success && b.success).toBe(true);
    if (a.success && b.success) {
      expect(a.data.products.map((p) => p.id)).toEqual(["p1"]);
      expect(b.data.products.map((p) => p.id)).toEqual(["p1"]);
    }
  });
});
