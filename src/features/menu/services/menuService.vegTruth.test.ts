import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// mapProductDoc is pure, but importing the service pulls the Firestore config.
vi.mock("firebase/firestore", () => ({
  getDocs: vi.fn(),
  getDoc: vi.fn(),
  doc: vi.fn(),
  query: vi.fn(),
  collection: vi.fn(),
  where: vi.fn(),
  limit: vi.fn(),
  onSnapshot: vi.fn(),
}));
vi.mock("@/core/config/firebase", () => ({ db: {} }));

import { mapProductDoc } from "./menuService";

describe("unknown veg status is preserved end-to-end", () => {
  const base = { name: "Test Burger", price: 199 };

  it("returns undefined when the product doc carries no diet signal", () => {
    const product = mapProductDoc(base, "p_unknown");
    expect(product).not.toBeNull();
    expect(product!.veg).toBeUndefined();
  });

  it("still maps explicit diet markers", () => {
    expect(mapProductDoc({ ...base, isVeg: false }, "p_nonveg")!.veg).toBe(false);
    expect(mapProductDoc({ ...base, veg: true }, "p_veg")!.veg).toBe(true);
    expect(mapProductDoc({ ...base, dietaryTag: "veg" }, "p_tag_veg")!.veg).toBe(true);
    expect(mapProductDoc({ ...base, dietaryTag: "nonveg" }, "p_tag_nonveg")!.veg).toBe(false);
    expect(mapProductDoc({ ...base, item_attributeid: "1" }, "p_attr_veg")!.veg).toBe(true);
    expect(mapProductDoc({ ...base, item_attributeid: "0" }, "p_attr_nonveg")!.veg).toBe(false);
    expect(mapProductDoc({ ...base, dietaryTag: "non-veg" }, "p_tag_nonveg2")!.veg).toBe(false);
  });

  it("leaves unfamiliar dietary markers undefined, never non-veg", () => {
    for (const dietaryTag of ["jain", "egg", "vegan", "unknown"]) {
      const product = mapProductDoc({ ...base, dietaryTag }, `p_${dietaryTag}`);
      expect(product!.veg, `dietaryTag ${dietaryTag}`).toBeUndefined();
    }
    expect(
      mapProductDoc({ ...base, item_attributeid: "7" }, "p_attr_unknown")!.veg,
    ).toBeUndefined();
  });
});

describe("callers never coerce unknown veg to vegetarian", () => {
  const callers = [
    "../../../routes/search.tsx",
    "../../../routes/menu.index.tsx",
    "../../../routes/menu.product.$productId.tsx",
  ] as const;

  for (const caller of callers) {
    it(`${caller} passes veg through unchanged`, () => {
      const source = readFileSync(resolve(__dirname, caller), "utf8");
      expect(source).not.toMatch(/veg\s*\?\?\s*true/);
      expect(source).toMatch(/veg:\s*(?:p|product)\.veg\s*,/);
    });
  }
});
