import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * POS tombstone parity with the backend canonical rule
 * (`soldOutTimer.scheduler.ts` isPosDelisted):
 * `delistedFromPos === true || ghostRetired === true || deleted === true`.
 *
 * `menuSyncWebhook` can leave a tombstone flag set alongside a stale
 * `inStock: true`, and `inStock: true` alone used to make the item sellable
 * on menu rails and product detail.
 */
const firestore = vi.hoisted(() => ({
  getDoc: vi.fn(),
  getDocs: vi.fn(),
  doc: vi.fn(),
  query: vi.fn(),
  collection: vi.fn(),
  where: vi.fn(),
  limit: vi.fn(),
  onSnapshot: vi.fn(),
}));

vi.mock("firebase/firestore", () => firestore);
vi.mock("@/core/config/firebase", () => ({ db: { __db: true } }));
vi.mock("@/features/stores/services/outletConfigService", () => ({
  STORE_NOT_LINKED_CODE: "STORE_NOT_LINKED",
  outletConfigService: {
    getMenuScope: vi.fn(async () => ({ success: true, data: { restId: "rest_1" } })),
  },
}));

import { mapProductDoc, menuService, toCatalogueProduct } from "./menuService";

const baseDoc = {
  name: "Paneer Wrap",
  price: 199,
  inStock: true,
  isAvailable: true,
  available: true,
  restId: "rest_1",
  categoryId: "cat_wraps",
};

const tombstoneFlags = ["delistedFromPos", "ghostRetired", "deleted"] as const;

beforeEach(() => {
  vi.clearAllMocks();
  firestore.doc.mockImplementation((_db: unknown, collectionName: string, id: string) => ({
    __doc: { collectionName, id },
  }));
  firestore.getDoc.mockImplementation(
    async (ref: { __doc: { collectionName: string; id: string } }) => ({
      id: ref.__doc.id,
      exists: () => true,
      data: () => ({ ...baseDoc, delistedFromPos: true }),
    }),
  );
});

describe("mapProductDoc POS tombstone flags", () => {
  it.each(tombstoneFlags)(
    "marks inStock false for %s: true even when inStock/isAvailable/available are true",
    (flag) => {
      const product = mapProductDoc({ ...baseDoc, [flag]: true }, "prod_tomb");
      expect(product).not.toBeNull();
      expect(product!.inStock).toBe(false);
      expect(toCatalogueProduct(product!).inStock).toBe(false);
    },
  );

  it("marks inStock false when multiple tombstone flags coexist with inStock: true", () => {
    const product = mapProductDoc(
      { ...baseDoc, delistedFromPos: true, ghostRetired: true, deleted: true },
      "prod_tomb",
    );
    expect(product?.inStock).toBe(false);
  });

  it("keeps inStock true when tombstone flags are false or absent", () => {
    expect(
      mapProductDoc(
        { ...baseDoc, delistedFromPos: false, ghostRetired: false, deleted: false },
        "prod_live",
      )?.inStock,
    ).toBe(true);
    expect(mapProductDoc({ ...baseDoc }, "prod_live")?.inStock).toBe(true);
  });

  it("leaves existing false-sibling availability behaviour unchanged", () => {
    expect(mapProductDoc({ ...baseDoc, isAvailable: false }, "prod_x")?.inStock).toBe(false);
    expect(mapProductDoc({ ...baseDoc, available: false }, "prod_x")?.inStock).toBe(false);
    expect(mapProductDoc({ ...baseDoc, priceAvailable: false }, "prod_x")?.inStock).toBe(false);
    expect(mapProductDoc({ ...baseDoc, inStock: false }, "prod_x")?.inStock).toBe(false);
    // Truthy non-boolean tombstone values do not tombstone (strict === true).
    expect(mapProductDoc({ ...baseDoc, delistedFromPos: "false" }, "prod_live")?.inStock).toBe(
      true,
    );
  });
});

describe("toProductDetails via menuService.getProduct — POS tombstones", () => {
  it.each(tombstoneFlags)(
    "getProduct yields details with inStock: false for tombstone %s",
    async (flag) => {
      firestore.getDoc.mockImplementation(async () => ({
        id: "prod_tomb",
        exists: () => true,
        data: () => ({ ...baseDoc, [flag]: true }),
      }));

      const result = await menuService.getProduct("prod_tomb", "store_1");

      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.data).not.toBeNull();
      expect(result.data!.inStock).toBe(false);
    },
  );

  it("getProduct still yields inStock: true for a non-tombstoned sellable doc", async () => {
    firestore.getDoc.mockImplementation(async () => ({
      id: "prod_live",
      exists: () => true,
      data: () => ({ ...baseDoc, delistedFromPos: false, ghostRetired: false }),
    }));

    const result = await menuService.getProduct("prod_live", "store_1");

    expect(result.success).toBe(true);
    if (result.success) expect(result.data?.inStock).toBe(true);
  });
});
