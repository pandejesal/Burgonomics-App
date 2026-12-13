import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * mapToCustomizationGroups must skip malformed groups/options instead of
 * throwing inside snap.forEach (which would reject the whole store menu).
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

import { mapProductDoc, menuService } from "./menuService";

let docsByCollection: Map<string, Map<string, Record<string, unknown>>>;

const storedDoc = (id: string, data: Record<string, unknown>) => ({
  id,
  exists: () => true,
  data: () => data,
  ref: { id },
});

beforeEach(() => {
  docsByCollection = new Map<string, Map<string, Record<string, unknown>>>([
    ["stores", new Map<string, Record<string, unknown>>([["store_1", { petpoojaRestId: "rest_1" }]])],
    [
      "products",
      new Map<string, Record<string, unknown>>([
        [
          "prod_1",
          {
            name: "Burger",
            price: 199,
            inStock: true,
            restId: "rest_1",
            customizations: [
              null,
              "junk",
              42,
              { id: "bad_opts", name: "Bad opts", options: "nope" },
              {
                id: "ok",
                name: "Size",
                options: [
                  null,
                  "junk",
                  { id: "opt_s", name: "Small", price: 0 },
                  { id: "opt_l", name: "Large", price: 40 },
                ],
              },
            ],
          },
        ],
      ]),
    ],
  ]);

  firestore.doc.mockImplementation((_db: unknown, name: string, id: string) => ({
    __doc: { collectionName: name, id },
  }));
  firestore.collection.mockImplementation((_db: unknown, name: string) => ({
    __collection: name,
  }));
  firestore.query.mockImplementation((base: { __collection: string }) => ({
    __query: base.__collection,
  }));
  firestore.where.mockImplementation(() => ({}));
  firestore.limit.mockImplementation(() => ({}));
  firestore.getDocs.mockResolvedValue({ empty: true, docs: [] });
  firestore.getDoc.mockImplementation(
    async (ref: { __doc: { collectionName: string; id: string } }) => {
      const { collectionName, id } = ref.__doc;
      const data = docsByCollection.get(collectionName)?.get(id);
      return data
        ? storedDoc(id, data)
        : { id, exists: () => false, data: () => undefined, ref: { id } };
    },
  );
});

describe("mapToCustomizationGroups malformed-entry guards", () => {
  it("skips null/non-object groups and options, keeps valid ones, treats non-array options as []", async () => {
    const result = await menuService.getProduct("prod_1", "store_1");

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data?.customizations?.map((g) => g.id)).toEqual(["bad_opts", "ok"]);
    expect(result.data?.customizations?.[0].options).toEqual([]);
    expect(result.data?.customizations?.[1].options.map((o) => o.id)).toEqual([
      "opt_s",
      "opt_l",
    ]);
    expect(result.data?.customizations?.[1].options[1]).toMatchObject({
      name: "Large",
      priceDelta: 40,
      outOfStock: false,
    });
  });

  it("does not throw on a product whose customization entries are all malformed", () => {
    const product = mapProductDoc(
      {
        name: "Burger",
        price: 199,
        customizations: [null, { id: "g", options: { not: "array" } }, { options: [null] }],
      },
      "prod_bad",
    );

    expect(product).not.toBeNull();
    expect(product!.customizable).toBe(true); // valid group shells survive with []
  });
});
