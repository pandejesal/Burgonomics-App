/**
 * Cart "To Pay" composition (GST audit finding 2).
 *
 * The cart used to add the engine `taxes` (which include packaging GST) while
 * hiding the packaging fee, so the payable carried GST on a charge the rows
 * called "Calculated at checkout".
 *
 * Rule under test:
 *  - a ready quote for THIS order type → packaging/delivery rows carry the
 *    server's fees and To Pay equals the engine grandTotal;
 *  - no usable quote → fees hidden AND only the food GST is added.
 */
import { describe, expect, it } from "vitest";
import type { CartTotals } from "@/features/cart/models";
import type { CheckoutFeesReady } from "@/features/checkout/state/checkoutFeesTypes";
import { cartBillView } from "./cartBill";

const NOW = Date.now();

const TOTALS: CartTotals = {
  subtotal: 500,
  itemDiscount: 0,
  promoDiscount: 50,
  // 5% on 450 food = 22.50; 5% on 15 packaging = 0.75 → 23.25.
  taxes: 23.25,
  foodGst: 22.5,
  packagingGst: 0.75,
  taxModel: "exclusive",
  cgst: 11.63,
  sgst: 11.62,
  gstRate: 0.05,
  deliveryFee: 40,
  packingFee: 15,
  // 450 + 15 + 0.75 + 22.50 + 40 = 528.25
  grandTotal: 528.25,
  currency: "INR",
};

function ready(overrides: Partial<CheckoutFeesReady> = {}): CheckoutFeesReady {
  return {
    status: "ready",
    orderType: "delivery",
    packagingFee: 15,
    deliveryFee: 40,
    deliveryQuoteId: "q_del",
    provider: "borzo",
    expiresAt: NOW + 60_000,
    ...overrides,
  };
}

const base = { totals: TOTALS, subtotal: 500, discountAmount: 50, now: NOW } as const;

describe("cartBillView — a usable quote makes the fees known", () => {
  it("prints the quoted packaging/delivery fees and matches the engine grandTotal", () => {
    const view = cartBillView({ ...base, checkoutFees: ready(), fulfillment: "delivery" });

    expect(view.packagingKnown).toBe(true);
    expect(view.packagingFee).toBe(15);
    expect(view.deliveryFeeKnown).toBe(true);
    expect(view.deliveryFee).toBe(40);
    // Full GST (food + packaging) is added because the packaging row is shown.
    expect(view.gstAmount).toBe(23.25);
    // 500 - 50 + 15 + 40 + 23.25 = 528.25 — the engine's own grandTotal.
    expect(view.toPay).toBe(TOTALS.grandTotal);
  });

  it("keeps takeaway packaging known and drops the delivery row", () => {
    const view = cartBillView({
      ...base,
      checkoutFees: ready({
        orderType: "takeaway",
        deliveryFee: 0,
        deliveryQuoteId: null,
        expiresAt: null,
      }),
      fulfillment: "takeaway",
    });

    expect(view.packagingKnown).toBe(true);
    expect(view.packagingFee).toBe(15);
    expect(view.deliveryFeeKnown).toBe(false);
    expect(view.deliveryFee).toBe(0);
    expect(view.toPay).toBe(488.25); // 450 + 15 + 23.25
  });
});

describe("cartBillView — hidden fees never carry their GST", () => {
  it("adds only the FOOD GST when no quote exists, even if totals carry a packaging GST", () => {
    const view = cartBillView({
      totals: TOTALS,
      checkoutFees: { status: "idle" },
      fulfillment: "delivery",
      subtotal: 500,
      discountAmount: 50,
      now: NOW,
    });

    expect(view.packagingKnown).toBe(false);
    expect(view.packagingFee).toBe(0);
    expect(view.deliveryFeeKnown).toBe(false);
    expect(view.deliveryFee).toBe(0);
    // NOT 23.25: the 0.75 packaging GST would charge a hidden fee.
    expect(view.gstAmount).toBe(22.5);
    expect(view.toPay).toBe(472.5); // 450 + 22.50
  });

  it("ignores a ready quote priced for a different store", () => {
    const view = cartBillView({
      ...base,
      storeId: "store_b",
      checkoutFees: ready({ storeId: "store_a" }),
      fulfillment: "delivery",
    });

    expect(view.packagingKnown).toBe(false);
    expect(view.packagingFee).toBe(0);
    expect(view.deliveryFeeKnown).toBe(false);
    expect(view.deliveryFee).toBe(0);
    expect(view.gstAmount).toBe(22.5);
    expect(view.toPay).toBe(472.5);
  });

  it("accepts a ready quote when its store matches the current cart store", () => {
    const view = cartBillView({
      ...base,
      storeId: "store_a",
      checkoutFees: ready({ storeId: "store_a" }),
      fulfillment: "delivery",
    });

    expect(view.packagingKnown).toBe(true);
    expect(view.packagingFee).toBe(15);
    expect(view.deliveryFeeKnown).toBe(true);
    expect(view.deliveryFee).toBe(40);
    expect(view.toPay).toBe(TOTALS.grandTotal);
  });

  it("treats a quote for ANOTHER order type as hidden fees", () => {
    const view = cartBillView({
      ...base,
      checkoutFees: ready(),
      fulfillment: "takeaway",
    });

    expect(view.packagingKnown).toBe(false);
    expect(view.deliveryFeeKnown).toBe(false);
    expect(view.gstAmount).toBe(22.5);
    expect(view.toPay).toBe(472.5);
  });

  it("treats an EXPIRED delivery quote as hidden fees", () => {
    const view = cartBillView({
      ...base,
      checkoutFees: ready({ expiresAt: NOW - 1_000 }),
      fulfillment: "delivery",
    });

    expect(view.packagingKnown).toBe(false);
    expect(view.deliveryFeeKnown).toBe(false);
    expect(view.gstAmount).toBe(22.5);
  });

  it("falls back to the food GST on a taxable amount when no totals exist yet", () => {
    const view = cartBillView({
      totals: null,
      checkoutFees: { status: "idle" },
      fulfillment: "delivery",
      subtotal: 500,
      discountAmount: 50,
      now: NOW,
    });

    expect(view.packagingKnown).toBe(false);
    expect(view.deliveryFeeKnown).toBe(false);
    expect(view.gstAmount).toBe(22.5); // 5% of 450
    expect(view.toPay).toBe(472.5);
  });

  it("does not bill packaging GST on a dine-in bill whose packaging row is hidden", () => {
    const view = cartBillView({
      ...base,
      checkoutFees: ready({
        orderType: "dinein",
        deliveryFee: 0,
        deliveryQuoteId: null,
        expiresAt: null,
      }),
      fulfillment: "dinein",
    });

    // BillBreakdown never shows packaging for dine-in, so it must stay out of
    // the payable (fee and its GST alike).
    expect(view.packagingKnown).toBe(false);
    expect(view.packagingFee).toBe(0);
    expect(view.deliveryFeeKnown).toBe(false);
    expect(view.gstAmount).toBe(22.5);
    expect(view.toPay).toBe(472.5);
  });
});

describe("cartBillView — item-level discounts reach To Pay", () => {
  // The pricing engine subtracts `itemDiscount` from the taxable food amount,
  // so To Pay must include it or it overstates the payable. Synthetic numbers:
  // ₹500 food - ₹50 item - ₹50 coupon = ₹400 taxable; 5% food GST = ₹20;
  // ₹15 packaging + ₹0.75 GST + ₹40 delivery = ₹475.75.
  const itemTotals: CartTotals = {
    subtotal: 500,
    itemDiscount: 50,
    promoDiscount: 50,
    taxes: 20.75,
    foodGst: 20,
    packagingGst: 0.75,
    taxModel: "exclusive",
    cgst: 10.38,
    sgst: 10.37,
    gstRate: 0.05,
    deliveryFee: 40,
    packingFee: 15,
    grandTotal: 475.75,
    currency: "INR",
  };

  it("subtracts itemDiscount and still matches the engine grandTotal", () => {
    const view = cartBillView({
      totals: itemTotals,
      checkoutFees: ready(),
      fulfillment: "delivery",
      subtotal: 500,
      discountAmount: 50,
      itemDiscount: 50,
      now: NOW,
    });

    expect(view.gstAmount).toBe(20.75);
    expect(view.toPay).toBe(itemTotals.grandTotal);
  });

  it("subtracts itemDiscount when no quote makes the fees hidden", () => {
    const view = cartBillView({
      totals: itemTotals,
      checkoutFees: { status: "idle" },
      fulfillment: "delivery",
      subtotal: 500,
      discountAmount: 50,
      itemDiscount: 50,
      now: NOW,
    });

    // Hidden fees: food GST only, and the item discount is still payable-side.
    expect(view.gstAmount).toBe(20);
    expect(view.toPay).toBe(420); // 500 - 50 - 50 + 20
  });
});
