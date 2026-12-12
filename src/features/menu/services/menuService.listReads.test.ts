import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Menu list reads must report failures as failures.
 *
 * `listCustomizations`, `listRelatedProducts`, `listPopular`, `listFeatured`
 * and `listTrending` used to catch every error and answer `ok([])`, so a
 * permission error, an offline read or an outage was indistinguishable from an
 * honest empty menu — the UI hid a broken read as a merchandising fact.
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

import { menuService } from "./menuService";

beforeEach(() => {
  vi.clearAllMocks();
  firestore.doc.mockImplementation((_db: unknown, collectionName: string, id: string) => ({
    __doc: { collectionName, id },
  }));
  firestore.collection.mockImplementation((_db: unknown, name: string) => ({ __collection: name }));
  firestore.where.mockImplementation(() => ({ kind: "where" }));
  firestore.limit.mockImplementation(() => ({ kind: "limit" }));
  firestore.query.mockImplementation(() => ({ __query: true }));
  // The store resolves, so each read reaches the `products` query that then
  // fails. A product doc read fails too (getProduct must not mask it).
  firestore.getDoc.mockImplementation(async (ref: { __doc: { collectionName: string } }) => {
    if (ref.__doc.collectionName === "stores") {
      return { exists: () => true, data: () => ({ petpoojaRestId: "rest_fail" }), id: "store_1" };
    }
    throw new Error("permission-denied");
  });
  firestore.getDocs.mockImplementation(async () => {
    throw new Error("permission-denied");
  });
});

describe("menuService list reads fail closed", () => {
  it("returns success:false from every list read when the backing read throws", async () => {
    const results = await Promise.all([
      menuService.listCustomizations("prod_1", "store_fail_customizations"),
      menuService.listRelatedProducts("prod_1", "store_fail_customizations"),
      menuService.listPopular("store_fail_popular"),
      menuService.listFeatured("store_fail_featured"),
      menuService.listTrending("store_fail_trending"),
    ]);

    for (const result of results) {
      expect(result.success).toBe(false);
      if (result.success) continue;
      expect(result.error.code).toBe("MENU_FETCH_FAILED");
      expect(result.error.message.length).toBeGreaterThan(0);
    }
  });
});
