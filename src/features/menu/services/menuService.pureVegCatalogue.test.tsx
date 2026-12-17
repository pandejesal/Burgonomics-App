/**
 * Pure-veg catalogue boundary (owner constraint: 100% Pure Veg menu).
 *
 * `mapProductDoc` preserves an unknown/non-veg marker on purpose (see
 * menuService.vegTruth.test.ts). The CUSTOMER CATALOGUE, however, is
 * contractually pure veg, so the service clamps every catalogue product to
 * `veg: true` before it can render. This pins that a `0000`/unknown-veg doc
 * (and an explicit non-veg anomaly) never paints the non-veg mark.
 */
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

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

import { mapProductDoc, toCatalogueProduct } from "./menuService";
import { VegIndicator } from "@/shared/components/common/VegIndicator";

const base = { name: "Paneer Burger", price: 199 };

function markFor(doc: Record<string, unknown>) {
  const product = mapProductDoc(doc, `p_${String(doc.item_attributeid ?? "x")}`);
  expect(product).not.toBeNull();
  return renderToStaticMarkup(<VegIndicator veg={toCatalogueProduct(product!).veg} />);
}

describe("pure-veg catalogue boundary", () => {
  it("renders the veg mark (never non-veg) for a 0000/unknown-veg doc", () => {
    const html = markFor({ ...base, item_attributeid: "0000" });
    expect(html).toContain('data-veg="veg"');
    expect(html).not.toContain('data-veg="non-veg"');
    expect(html).not.toContain("Non-vegetarian");
  });

  it("clamps an explicit non-veg anomaly to veg under the pure-veg claim", () => {
    const html = markFor({ ...base, isVeg: false });
    expect(html).toContain('data-veg="veg"');
    expect(html).not.toContain('data-veg="non-veg"');
  });

  it("maps a doc with no diet signal to a veg mark, matching the menu promise", () => {
    const product = toCatalogueProduct(mapProductDoc(base, "p_unknown")!);
    const html = renderToStaticMarkup(<VegIndicator veg={product.veg} />);
    expect(html).toContain('data-veg="veg"');
    expect(html).not.toContain('data-veg="non-veg"');
  });
});
