/**
 * W17-R1-F02: a legacy/server totals object can be partial ({grandTotal} only,
 * {}), carry non-finite numbers, or be missing entirely. The summary must
 * never print ₹NaN: only finite rows render and the grand total stays honest.
 */
import { describe, expect, it } from "vitest";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { OrderPriceSummary } from "./OrderPriceSummary";
import type { CartTotals } from "@/features/cart/models";

const render = (totals: Partial<CartTotals> | null | undefined) =>
  renderToStaticMarkup(<OrderPriceSummary totals={totals} />);

describe("OrderPriceSummary — partial/legacy totals", () => {
  it("renders every money row for a complete totals object", () => {
    const html = render({
      subtotal: 299,
      itemDiscount: 20,
      promoDiscount: 10,
      taxes: 15,
      packingFee: 5,
      deliveryFee: 30,
      grandTotal: 319,
    } as CartTotals);
    expect(html).toContain("Subtotal");
    expect(html).toContain("Item discount");
    expect(html).toContain("Promo");
    expect(html).toContain("Packing");
    expect(html).toContain("Delivery");
    expect(html).toContain("Grand total");
    expect(html).toContain("319.00");
    expect(html).not.toContain("NaN");
  });

  it("keeps a finite grand total and hides absent rows for {grandTotal:100}", () => {
    const html = render({ grandTotal: 100 });
    expect(html).toContain("100.00");
    expect(html).not.toContain("NaN");
    // Subtotal/tax rows have no value to state, so they are withheld rather
    // than rendered as ₹0.00 or ₹NaN.
    expect(html).not.toContain("Subtotal");
  });

  it("renders an honest unavailable grand total for an empty totals object", () => {
    const html = render({});
    expect(html).toContain("Grand total");
    expect(html).toContain("Unavailable");
    expect(html).not.toContain("NaN");
  });

  it("hides rows whose values are not finite numbers", () => {
    const html = render({
      subtotal: Number.NaN,
      itemDiscount: Number.POSITIVE_INFINITY,
      taxes: Number.NEGATIVE_INFINITY,
      grandTotal: 250,
    });
    expect(html).not.toContain("NaN");
    expect(html).not.toContain("Infinity");
    expect(html).not.toContain("Subtotal");
    expect(html).toContain("250.00");
  });

  it("renders without a totals object at all (legacy cached order)", () => {
    const html = render(undefined);
    expect(html).toContain("Unavailable");
    expect(html).not.toContain("NaN");
  });
});
