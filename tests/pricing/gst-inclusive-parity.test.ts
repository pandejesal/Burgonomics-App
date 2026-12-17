/**
 * Exclusive-GST parity vectors (owner pricing decision: menu prices EXCLUDE
 * 5% GST, added at checkout; 5% GST is also added on the packaging fee).
 *
 * Per component, in paise exactly as the server computes:
 * `foodGst = Math.round(toPaise(taxable) * 0.05) / 100` and
 * `packagingGst = Math.round(toPaise(packagingFee) * 0.05) / 100`;
 * `taxes = foodGst + packagingGst`; the delivery fee is untaxed. CGST/SGST
 * split the total tax paise exactly. Vectors: food 100, 105, 333, 1109, each
 * with and without a ₹21 discount.
 */
import { describe, expect, it } from "vitest";
import {
  calculateOrderTotals,
  toPaise,
  type PricingConfig,
} from "../../src/shared/pricing/pricingEngine";

const PACKAGING = 15; // server default packaging fee for this vector set
const DELIVERY = 47; // a courier-quoted fee, not a static one

/** Builds the exact input both repos assert on. */
function totalsFor(food: number, discount = 0, fulfillment: "delivery" | "takeaway" = "delivery") {
  const config: PricingConfig = {
    gstRate: 0.05,
    packagingFee: PACKAGING,
    deliveryFee: fulfillment === "delivery" ? DELIVERY : 0,
    minOrderAmount: 0,
  };
  return calculateOrderTotals({
    items: [{ unitPrice: food, quantity: 1 }],
    fulfillment,
    promoDiscount: discount,
    config,
  });
}

/** CGST + SGST must equal the reported GST to the paisa. */
const paise = (rupees: number) => Math.round(rupees * 100);

describe("GST is added at 5% on discounted food and on packaging", () => {
  const vectors: Array<{ food: number; discount: number; foodGst: number; taxes: number }> = [
    { food: 100, discount: 0, foodGst: 5, taxes: 5.75 },
    { food: 105, discount: 0, foodGst: 5.25, taxes: 6 },
    { food: 333, discount: 0, foodGst: 16.65, taxes: 17.4 },
    { food: 1109, discount: 0, foodGst: 55.45, taxes: 56.2 },
    { food: 100, discount: 21, foodGst: 3.95, taxes: 4.7 },
    { food: 105, discount: 21, foodGst: 4.2, taxes: 4.95 },
    { food: 333, discount: 21, foodGst: 15.6, taxes: 16.35 },
    { food: 1109, discount: 21, foodGst: 54.4, taxes: 55.15 },
  ];

  for (const v of vectors) {
    it(`adds ₹${v.foodGst} food GST (₹${v.taxes} total tax) on ₹${v.food} food with ₹${v.discount} off`, () => {
      const totals = totalsFor(v.food, v.discount);
      expect(totals.taxModel).toBe("exclusive");
      expect(totals.foodGst).toBe(v.foodGst);
      expect(totals.packagingGst).toBe(0.75); // 5% of the ₹15 packaging fee
      expect(totals.taxes).toBe(v.taxes);
      expect(paise(totals.cgst) + paise(totals.sgst)).toBe(paise(totals.taxes));
    });
  }
});

describe("grand total adds taxable food + GST + packaging + packaging GST + delivery", () => {
  it("builds the grand total in paise exactly", () => {
    for (const food of [100, 105, 333, 1109]) {
      const totals = totalsFor(food);
      // Free delivery at/above Rs.300 on the PRE-GST gross food subtotal.
      const delivery = food >= 300 ? 0 : DELIVERY;
      const expectedPaise =
        paise(food) +
        paise(totals.foodGst) +
        paise(PACKAGING) +
        paise(totals.packagingGst) +
        paise(delivery);
      expect(totals.grandTotal).toBe(expectedPaise / 100);
      expect(toPaise(totals.grandTotal)).toBe(expectedPaise);
    }
  });

  it("keeps the same total for takeaway without a delivery fee", () => {
    const totals = totalsFor(333, 0, "takeaway");
    expect(totals.deliveryFee).toBe(0);
    // 333 + 16.65 food GST + 15 packaging + 0.75 packaging GST.
    expect(totals.grandTotal).toBe(365.4);
  });
});
