import { describe, it, expect } from "vitest";
import {
  CGST_RATE,
  DEFAULT_PRICING_CONFIG,
  FREE_DELIVERY_THRESHOLD_PAISE,
  FREE_DELIVERY_THRESHOLD_RUPEES,
  GST_RATE,
  SGST_RATE,
  calculateOrderTotals,
  type PricingLineItem,
} from "@/shared/pricing/pricingEngine";

/**
 * Canonical-threshold pin. Supersedes the retired ₹349 assertion in
 * `routes/cart.test.tsx` (out of this task's ownership): the engine's
 * derived rupee constant IS the threshold, so a future schedule change
 * updates one literal here, not every test copy.
 */
describe("pricing constants — single source", () => {
  it("derives the ₹300 rupee threshold from the paise source", () => {
    expect(FREE_DELIVERY_THRESHOLD_RUPEES).toBe(300);
    expect(FREE_DELIVERY_THRESHOLD_PAISE).toBe(30_000);
    expect(FREE_DELIVERY_THRESHOLD_RUPEES * 100).toBe(FREE_DELIVERY_THRESHOLD_PAISE);
  });

  it("splits GST_RATE into CGST/SGST halves that sum back exactly", () => {
    expect(GST_RATE).toBe(0.05);
    expect(CGST_RATE + SGST_RATE).toBe(GST_RATE);
    expect(DEFAULT_PRICING_CONFIG.gstRate).toBe(GST_RATE);
  });

  it("grants free delivery at ≥₹300 gross, charges below it", () => {
    const config = { ...DEFAULT_PRICING_CONFIG, deliveryFee: 40 };
    const totalsAt = (unitPrice: number) =>
      calculateOrderTotals({
        items: [{ unitPrice, price: unitPrice, quantity: 1 } as PricingLineItem],
        fulfillment: "delivery",
        config,
      });

    expect(totalsAt(299.99).deliveryFee).toBe(40);
    expect(totalsAt(FREE_DELIVERY_THRESHOLD_RUPEES).deliveryFee).toBe(0);
    expect(totalsAt(301).deliveryFee).toBe(0);
  });

  it("measures the threshold on the gross subtotal, before discounts", () => {
    const totals = calculateOrderTotals({
      items: [{ unitPrice: 300, price: 300, quantity: 1 } as PricingLineItem],
      fulfillment: "delivery",
      promoDiscount: 100,
      config: { ...DEFAULT_PRICING_CONFIG, deliveryFee: 40 },
    });

    expect(totals.deliveryFee).toBe(0);
    // 300 - 100 coupon = 200 taxable; 5% GST added = 10.
    expect(totals.grandTotal).toBe(210);
  });
});
