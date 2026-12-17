import { describe, it, expect } from "vitest";
import {
  calculateOrderTotals,
  computeItemUnitPrice,
  computeItemLineTotal,
  DEFAULT_PRICING_CONFIG,
  resolvePricingConfig,
  type PricingLineItem,
} from "@/shared/pricing/pricingEngine";

/**
 * Regression suite for the add-on double-charge (Store-Readiness audit).
 *
 * `CartLine.unitPrice` is all-in — the customization modal and product page
 * bake `Σ modifier.priceDelta` into it before the line exists. Every display
 * path (cart rows, floating bar, order review, invoice, coupon math, Petpooja
 * POS payload) reads `unitPrice * qty`, so `computeItemUnitPrice` must not add
 * the deltas a second time.
 */
describe("pricingEngine — all-in unit price contract", () => {
  const customized = {
    unitPrice: 399, // 299 base + 40 bun + 35 cheese + 25 jalapeños
    price: 399,
    quantity: 2,
    modifiers: [
      { groupId: "grp_bun", optionId: "opt_gluten_free", priceDelta: 40 },
      { groupId: "grp_cheese", optionId: "opt_cheddar", priceDelta: 35 },
      { groupId: "grp_cheese", optionId: "opt_jalapenos", priceDelta: 25 },
    ],
  } as unknown as PricingLineItem;

  it("does not re-add modifier deltas to an all-in unitPrice", () => {
    expect(computeItemUnitPrice(customized)).toBe(399);
    expect(computeItemLineTotal(customized)).toBe(798);
  });

  it("still prices a legacy base-shaped line (price only) from its modifiers", () => {
    const legacy = {
      price: 299,
      quantity: 1,
      modifiers: [{ groupId: "grp_bun", optionId: "opt_gluten_free", priceDelta: 40 }],
    } as unknown as PricingLineItem;

    expect(computeItemUnitPrice(legacy)).toBe(339);
  });

  it("fails closed on a non-finite unit price", () => {
    expect(computeItemUnitPrice({ unitPrice: Number.NaN } as PricingLineItem)).toBe(0);
    expect(computeItemUnitPrice({ unitPrice: -5 } as PricingLineItem)).toBe(0);
    expect(computeItemUnitPrice(null as unknown as PricingLineItem)).toBe(0);
  });

  it("adds 5% GST on top of the pre-GST subtotal - grandTotal includes taxes", () => {
    const totals = calculateOrderTotals({
      items: [customized],
      fulfillment: "delivery",
      config: DEFAULT_PRICING_CONFIG,
    });

    // GST is EXCLUSIVE: subtotal is the pre-GST line amount, and the grand
    // total adds food GST + packaging + delivery (+ packaging GST, 0 here).
    expect(totals.subtotal).toBe(798);
    expect(totals.foodGst).toBe(39.9); // 5% of 798
    expect(totals.packagingGst).toBe(0);
    expect(totals.taxes).toBe(39.9);
    expect(totals.taxModel).toBe("exclusive");
    expect(totals.grandTotal).toBe(837.9);
    expect(totals.grandTotal).toBeGreaterThan(totals.subtotal);
  });

  it("matches the server vector: 100 food + 15 packaging - 10 discount, delivery 0", () => {
    const totals = calculateOrderTotals({
      items: [{ unitPrice: 100, price: 100, quantity: 1 } as PricingLineItem],
      fulfillment: "delivery",
      promoDiscount: 10,
      config: { ...DEFAULT_PRICING_CONFIG, packagingFee: 15, deliveryFee: 0 },
    });

    expect(totals.subtotal).toBe(100);
    expect(totals.foodGst).toBe(4.5); // 5% of (100 - 10)
    expect(totals.packagingGst).toBe(0.75); // 5% of 15
    expect(totals.taxes).toBe(5.25);
    expect(totals.grandTotal).toBe(110.25);
    // CGST + SGST reconcile to the paise.
    const paise = (v: number) => Math.round(v * 100);
    expect(paise(totals.cgst) + paise(totals.sgst)).toBe(paise(totals.taxes));
    expect(totals.cgst).toBe(2.63);
    expect(totals.sgst).toBe(2.62);
  });

  it("zeroes GST and total when a coupon covers the whole basket", () => {
    const totals = calculateOrderTotals({
      items: [{ unitPrice: 100, price: 100, quantity: 1 } as PricingLineItem],
      fulfillment: "takeaway",
      promoDiscount: 100,
      config: { ...DEFAULT_PRICING_CONFIG, packagingFee: 0, deliveryFee: 0 },
    });

    expect(totals.foodGst).toBe(0);
    expect(totals.taxes).toBe(0);
    expect(totals.grandTotal).toBe(0);
  });

  it("clamps an item discount above the subtotal instead of letting it go negative", () => {
    // A hand-edited persisted discount (or a stale quote after the basket
    // shrank) used to pass through unbounded: the promo clamp only measured
    // itself against `subtotal - itemDiscount`, so the returned `itemDiscount`
    // could exceed the basket.
    const totals = calculateOrderTotals({
      items: [{ unitPrice: 100, price: 100, quantity: 1 } as PricingLineItem],
      fulfillment: "delivery",
      itemDiscount: 500,
      config: { ...DEFAULT_PRICING_CONFIG, packagingFee: 15, deliveryFee: 40 },
    });

    expect(totals.subtotal).toBe(100);
    expect(totals.itemDiscount).toBe(100);
    expect(totals.promoDiscount).toBe(0);
    expect(totals.foodGst).toBe(0);
    expect(totals.taxes).toBe(0.75); // packaging GST only
    // 0 food + 0.75 packaging GST + 15 packaging + 40 delivery.
    expect(totals.grandTotal).toBe(55.75);
  });

  it("splits a single paisa of tax exactly between CGST and SGST", () => {
    const totals = calculateOrderTotals({
      items: [{ unitPrice: 0.2, price: 0.2, quantity: 1 } as PricingLineItem],
      fulfillment: "takeaway",
      config: { ...DEFAULT_PRICING_CONFIG, packagingFee: 0, deliveryFee: 0 },
    });

    expect(totals.taxes).toBe(0.01);
    expect(Math.round(totals.cgst * 100) + Math.round(totals.sgst * 100)).toBe(1);
    expect(totals.grandTotal).toBe(0.21);
  });

  it("measures free delivery on the PRE-GST subtotal, not the taxed amount", () => {
    const config = { ...DEFAULT_PRICING_CONFIG, deliveryFee: 40 };
    // 286 pre-GST is below Rs.300 even though 286 + 5% GST (300.30) crosses it.
    const totals = calculateOrderTotals({
      items: [{ unitPrice: 286, price: 286, quantity: 1 } as PricingLineItem],
      fulfillment: "delivery",
      config,
    });

    expect(totals.deliveryFee).toBe(40);
  });

  it("waives delivery at Rs.300 of gross food and charges it below", () => {
    const config = { ...DEFAULT_PRICING_CONFIG, deliveryFee: 40 };
    const paid = calculateOrderTotals({
      items: [{ unitPrice: 200, price: 200, quantity: 1 } as PricingLineItem],
      fulfillment: "delivery",
      config,
    });
    expect(paid.deliveryFee).toBe(40);
    // 200 + 40 delivery + 10 food GST (packaging is 0 here).
    expect(paid.grandTotal).toBe(250);

    const free = calculateOrderTotals({
      items: [{ unitPrice: 300, price: 300, quantity: 1 } as PricingLineItem],
      fulfillment: "delivery",
      config,
    });
    expect(free.deliveryFee).toBe(0);
    expect(free.grandTotal).toBe(315); // 300 + 15 food GST
  });

  it("uses the server-resolved outlet threshold instead of the Rs.300 default", () => {
    const config = {
      ...DEFAULT_PRICING_CONFIG,
      deliveryFee: 40,
      freeDeliveryThresholdPaise: 49_900,
    };
    const totalsAt = (unitPrice: number) =>
      calculateOrderTotals({
        items: [{ unitPrice, price: unitPrice, quantity: 1 } as PricingLineItem],
        fulfillment: "delivery",
        config,
      });

    // Rs.350 is above the old Rs.300 default but below this outlet's Rs.499.
    expect(totalsAt(350).deliveryFee).toBe(40);
    expect(totalsAt(498).deliveryFee).toBe(40);
    expect(totalsAt(499).deliveryFee).toBe(0);
    expect(totalsAt(500).deliveryFee).toBe(0);
  });

  it("honours a lower outlet threshold and treats it as inclusive", () => {
    const config = {
      ...DEFAULT_PRICING_CONFIG,
      deliveryFee: 40,
      freeDeliveryThresholdPaise: 20_000,
    };
    const totalsAt = (unitPrice: number) =>
      calculateOrderTotals({
        items: [{ unitPrice, price: unitPrice, quantity: 1 } as PricingLineItem],
        fulfillment: "delivery",
        config,
      });

    expect(totalsAt(150).deliveryFee).toBe(40);
    expect(totalsAt(200).deliveryFee).toBe(0);
    expect(totalsAt(250).deliveryFee).toBe(0);
  });

  it("fails closed to Rs.300 when the config carries no usable threshold", () => {
    for (const bad of [undefined, 0, -1, Number.NaN]) {
      const totals = calculateOrderTotals({
        items: [{ unitPrice: 250, price: 250, quantity: 1 } as PricingLineItem],
        fulfillment: "delivery",
        config: {
          ...DEFAULT_PRICING_CONFIG,
          deliveryFee: 40,
          freeDeliveryThresholdPaise: bad as number | undefined,
        },
      });
      expect(totals.deliveryFee, `threshold ${String(bad)}`).toBe(40);
    }
  });

  it("resolvePricingConfig carries the server threshold and defaults to Rs.300", () => {
    expect(
      resolvePricingConfig({ fulfillment: "delivery", freeDeliveryThresholdPaise: 49_900 })
        .freeDeliveryThresholdPaise,
    ).toBe(49_900);
    expect(resolvePricingConfig({ fulfillment: "delivery" }).freeDeliveryThresholdPaise).toBe(
      30_000,
    );
    for (const bad of [0, -1, Number.NaN, null]) {
      expect(
        resolvePricingConfig({ fulfillment: "delivery", freeDeliveryThresholdPaise: bad })
          .freeDeliveryThresholdPaise,
      ).toBe(30_000);
    }
  });
});
