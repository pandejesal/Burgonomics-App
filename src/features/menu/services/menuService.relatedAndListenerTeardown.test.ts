import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Regression tests for two menuService defects:
 *
 * 1. `listRelatedProducts` excluded the current product by comparing catalog
 *    doc ids against the *caller-supplied* id. When the caller addresses the
 *    product by its legacy `petpoojaItemId` (the SKU the legacy join resolves),
 *    the resolved doc id differs, so the product appeared in its own
 *    "related" rail.
 * 2. Subscription callbacks could fire after the consumer unsubscribed: an
 *    in-flight snapshot/error event, and the async setup-failure path, both
 *    delivered to a dead consumer. Teardown also re-invoked the underlying
 *    Firestore unsubscribe on a second call.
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

const REST_ID = "rest_fix";
let sequence = 0;

const selfData = {
  restId: REST_ID,
  name: "Self Burger",
  price: 199,
  categoryId: "burgers",
  inStock: true,
  petpoojaItemId: "9001",
};
const otherData = {
  restId: REST_ID,
  name: "Other Burger",
  price: 149,
  categoryId: "burgers",
  inStock: true,
};
const farData = {
  restId: REST_ID,
  name: "Far Fries",
  price: 99,
  categoryId: "sides",
  inStock: true,
};

function catalogSnapshot() {
  const docs = [
    { id: "doc_self", data: () => selfData },
    { id: "doc_other", data: () => otherData },
    { id: "doc_far", data: () => farData },
  ];
  return {
    empty: false,
    docs,
    metadata: { fromCache: false },
    docChanges: () => [],
    forEach: (visit: (d: (typeof docs)[number]) => void) => docs.forEach(visit),
  };
}

const tick = async () => {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
};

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
  firestore.limit.mockImplementation((value: number) => ({ kind: "limit", value }));
  firestore.query.mockImplementation((base: unknown, ...constraints: unknown[]) => ({
    ...(base as object),
    constraints,
  }));
  firestore.getDoc.mockImplementation(async (ref: { collection: string; id: string }) => {
    if (ref.collection === "products" && ref.id === "doc_self") {
      return { exists: () => true, id: ref.id, data: () => selfData };
    }
    return { exists: () => false, id: ref.id, data: () => undefined };
  });
  firestore.getDocs.mockImplementation(
    async (q: { constraints: Array<{ field: string }> }) => {
      const isLegacyJoin = q.constraints.some((c) => c.field === "petpoojaItemId");
      if (isLegacyJoin) {
        const docs = [{ id: "doc_self", data: () => selfData }];
        return {
          empty: false,
          docs,
          forEach: (visit: (d: (typeof docs)[number]) => void) => docs.forEach(visit),
        };
      }
      return catalogSnapshot();
    },
  );
  outlet.getMenuScope.mockResolvedValue({ success: true, data: { restId: REST_ID } });
});

describe("listRelatedProducts self-exclusion", () => {
  it("excludes the current product when addressed by legacy petpoojaItemId", async () => {
    const result = await menuService.listRelatedProducts("9001", `store-rel-${sequence}`);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.map((p) => p.id)).toEqual(["doc_other"]);
  });

  it("excludes the current product when addressed by doc id", async () => {
    const result = await menuService.listRelatedProducts("doc_self", `store-rel-${sequence}`);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.map((p) => p.id)).toEqual(["doc_other"]);
  });
});

describe("subscription teardown", () => {
  it("does not deliver an in-flight snapshot after unsubscribe, and teardown is idempotent", async () => {
    let deliver: ((snapshot: unknown) => void) | undefined;
    const firestoreUnsub = vi.fn();
    firestore.onSnapshot.mockImplementation((_q: unknown, onNext: (s: unknown) => void) => {
      deliver = onNext;
      return firestoreUnsub;
    });

    const callback = vi.fn();
    const unsubscribe = menuService.subscribeStoreProducts(`store-live-${sequence}`, callback);
    await vi.waitFor(() => expect(firestore.onSnapshot).toHaveBeenCalledTimes(1));

    unsubscribe();
    deliver!(catalogSnapshot());
    expect(callback).not.toHaveBeenCalled();
    expect(firestoreUnsub).toHaveBeenCalledTimes(1);

    unsubscribe();
    expect(firestoreUnsub).toHaveBeenCalledTimes(1);
  });

  it("does not deliver a setup failure after unsubscribe during scope resolution", async () => {
    outlet.getMenuScope.mockRejectedValue(new Error("down"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const callback = vi.fn();

    const unsubscribe = menuService.subscribeCategories(`store-live-${sequence}`, callback);
    unsubscribe();
    await tick();

    expect(callback).not.toHaveBeenCalled();
    expect(firestore.onSnapshot).not.toHaveBeenCalled();
  });
});
