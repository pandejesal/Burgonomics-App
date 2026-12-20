/**
 * Resumed-order pricing (GST audit finding 1 + 3).
 *
 * Menu prices are PRE-GST 5%; new orders carry `taxModel: "exclusive"` and the
 * GST is ADDED on the discounted food and packaging fee. A legacy document has
 * no taxModel: its prices already contained GST, so nothing may be added.
 *
 * Resuming re-prices ONLY the delivery/packaging fees from the live quote —
 * everything else stays exactly as the server recorded it (discounts, the
 * legacy loyalty deduction, rounding).
 */
import { describe, expect, it } from "vitest";
import type { Order } from "@/features/orders/models";
import type { CheckoutFeesReady } from "@/features/checkout/state/checkoutFeesTypes";
import {
  resumeContextFromOrder,
  resumedOrderGstIsExclusive,
  resumeDisplayTotals,
  totalsFromOrder,
} from "./resumeContext";

const NOW = Date.now();

function order(overrides: Partial<Record<string, unknown>> = {}): Order {
  return {
    id: "ord_resume_gst",
    shortCode: "BG-GST",
    status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
    fulfillment: "takeaway",
    store: {
      id: "store_demo",
      name: "Burgonomics DEMO",
      address: "1 Test Road",
      area: "Vesu",
      city: "Surat",
      phone: "",
      lat: 23.0225,
      lng: 72.5714,
    },
    items: [],
    payment: { method: "online", label: "Pay Online", status: "pending" },
    placedAt: new Date(NOW - 60_000).toISOString(),
    ...overrides,
  } as unknown as Order;
}

function readyFees(overrides: Partial<CheckoutFeesReady> = {}): CheckoutFeesReady {
  return {
    status: "ready",
    orderType: "takeaway",
    packagingFee: 0,
    deliveryFee: 0,
    deliveryQuoteId: null,
    provider: null,
    expiresAt: null,
    ...overrides,
  };
}

/**
 * ₹100 food + ₹15 packaging, GST EXCLUSIVE:
 * foodGst 5.00 + packagingGst 0.75 → stored/charged grand total ₹120.75.
 */
const exclusiveOrder = () =>
  order({
    fulfillment: "takeaway",
    totals: {
      subtotal: 100,
      itemDiscount: 0,
      promoDiscount: 0,
      taxes: 5.75,
      foodGst: 5,
      packagingGst: 0.75,
      taxModel: "exclusive",
      cgst: 2.88,
      sgst: 2.87,
      gstRate: 0.05,
      deliveryFee: 0,
      packingFee: 15,
      grandTotal: 120.75,
      currency: "INR",
    },
  });

describe("totalsFromOrder — the GST stamp survives the read", () => {
  it("preserves taxModel, foodGst, packagingGst, fees and the stored total", () => {
    const totals = totalsFromOrder(exclusiveOrder());

    expect(totals).toMatchObject({
      subtotal: 100,
      packingFee: 15,
      deliveryFee: 0,
      taxes: 5.75,
      foodGst: 5,
      packagingGst: 0.75,
      taxModel: "exclusive",
      grandTotal: 120.75,
    });
  });

  it("keeps a legacy document WITHOUT a taxModel as inclusive (no stamp invented)", () => {
    const totals = totalsFromOrder(
      order({
        totals: {
          subtotal: 199,
          itemDiscount: 0,
          promoDiscount: 0,
          taxes: 9.48,
          cgst: 4.74,
          sgst: 4.74,
          gstRate: 0.05,
          deliveryFee: 0,
          packingFee: 0,
          grandTotal: 199,
          currency: "INR",
        },
      }),
    );

    expect(totals.taxModel).toBeUndefined();
    expect(totals.foodGst).toBeUndefined();
    expect(totals.packagingGst).toBeUndefined();
    expect(totals.grandTotal).toBe(199);
  });

  it("derives a missing exclusive grandTotal WITH the added GST, not from food+fees alone", () => {
    const order2 = exclusiveOrder() as unknown as { totals: Record<string, unknown> };
    delete order2.totals.grandTotal;

    const totals = totalsFromOrder(order2 as unknown as Order);
    // 100 + 15 + 5.00 + 0.75 = 120.75
    expect(totals.grandTotal).toBe(120.75);
  });

  it("treats a NEGATIVE stored grandTotal as unusable instead of passing it through", () => {
    // `orderPayableAmount` rejects a negative total and classifyResumableOrder
    // blocks the order (W30-R1 P3), so the resumed bill must never carry it.
    const totals = totalsFromOrder(
      order({
        totals: {
          subtotal: 100,
          itemDiscount: 0,
          promoDiscount: 0,
          taxes: 0,
          deliveryFee: 0,
          packingFee: 0,
          grandTotal: -50,
        },
      }),
    );
    expect(totals.grandTotal).toBe(100);
  });

  it("treats a negative stored grandTotal exactly like an absent one", () => {
    const base = { subtotal: 100, taxes: 0, deliveryFee: 0, packingFee: 0 };
    expect(totalsFromOrder(order({ totals: { ...base, grandTotal: -50 } })).grandTotal).toBe(
      totalsFromOrder(order({ totals: base })).grandTotal,
    );
    // ...and never emits a negative total even when no component is readable.
    expect(
      totalsFromOrder(order({ totals: { grandTotal: -50 } })).grandTotal,
    ).toBeGreaterThanOrEqual(0);
  });
});

describe("resumeContextFromOrder — a resumed bill carries the tax model", () => {
  it("shows/charges the stored ₹120.75 for an exclusive order when the quote matches", () => {
    const resume = resumeContextFromOrder(exclusiveOrder());
    expect(resume).not.toBeNull();
    expect(resume!.totals.grandTotal).toBe(120.75);
    expect(resume!.totals.taxModel).toBe("exclusive");

    const displayed = resumeDisplayTotals(
      resume!.totals,
      readyFees({ packagingFee: 15 }),
      resume!.fulfillment,
      NOW,
    );
    expect(displayed.grandTotal).toBe(120.75);
    expect(displayed.taxes).toBe(5.75);
    expect(displayed.packagingGst).toBe(0.75);
  });
});

describe("resumeDisplayTotals — only the FEES move", () => {
  it("applies a re-quoted packaging fee AND its GST to an exclusive order", () => {
    const displayed = resumeDisplayTotals(
      totalsFromOrder(exclusiveOrder()),
      readyFees({ packagingFee: 20 }),
      "takeaway",
      NOW,
    );

    // 100 food + 20 packaging + 5.00 food GST + 1.00 packaging GST = 126.00
    // (the stored 120.75 moved by the ₹5 packaging delta and its ₹0.25 GST).
    expect(displayed.grandTotal).toBe(126);
    expect(displayed.packingFee).toBe(20);
    expect(displayed.packagingGst).toBe(1);
    expect(displayed.taxes).toBe(6);
    expect(displayed.foodGst).toBe(5);
    // CGST/SGST still split the exact tax paise.
    expect(Math.round(displayed.cgst * 100) + Math.round(displayed.sgst * 100)).toBe(600);
  });

  it("honours the free-delivery waiver on an exclusive delivery order", () => {
    const stored = totalsFromOrder(
      order({
        fulfillment: "delivery",
        totals: {
          subtotal: 100,
          itemDiscount: 0,
          promoDiscount: 0,
          taxes: 5.75,
          foodGst: 5,
          packagingGst: 0.75,
          taxModel: "exclusive",
          cgst: 2.88,
          sgst: 2.87,
          gstRate: 0.05,
          deliveryFee: 0,
          packingFee: 15,
          grandTotal: 120.75,
          currency: "INR",
        },
      }),
    );

    const waived = resumeDisplayTotals(
      stored,
      readyFees({
        orderType: "delivery",
        packagingFee: 15,
        deliveryFee: 49,
        freeDeliveryApplied: true,
        deliveryQuoteId: "q_del",
        expiresAt: NOW + 60_000,
      }),
      "delivery",
      NOW,
    );
    // The courier quote is absorbed by the brand: no ₹49 is resurrected.
    expect(waived.deliveryFee).toBe(0);
    expect(waived.grandTotal).toBe(120.75);

    const charged = resumeDisplayTotals(
      stored,
      readyFees({
        orderType: "delivery",
        packagingFee: 15,
        deliveryFee: 49,
        freeDeliveryApplied: false,
        deliveryQuoteId: "q_del",
        expiresAt: NOW + 60_000,
      }),
      "delivery",
      NOW,
    );
    expect(charged.deliveryFee).toBe(49);
    expect(charged.grandTotal).toBe(169.75);
  });

  it("keeps a legacy inclusive order's stored total (loyalty deduction included) instead of recomputing", () => {
    // Menu 300, coupon 20, packaging 10, delivery 20 = 310 pre-loyalty; the
    // stored total is 290 because a legacy ₹20 loyalty redemption was applied.
    const stored = totalsFromOrder(
      order({
        fulfillment: "delivery",
        totals: {
          subtotal: 300,
          itemDiscount: 0,
          promoDiscount: 20,
          taxes: 13.81,
          cgst: 6.91,
          sgst: 6.9,
          gstRate: 0.05,
          deliveryFee: 20,
          packingFee: 10,
          grandTotal: 290,
          currency: "INR",
        },
      }),
    );

    const sameFees = resumeDisplayTotals(
      stored,
      readyFees({
        orderType: "delivery",
        packagingFee: 10,
        deliveryFee: 20,
        deliveryQuoteId: "q_legacy",
        expiresAt: NOW + 60_000,
      }),
      "delivery",
      NOW,
    );
    // The naive subtotal arithmetic (310) would have invented ₹20 the customer
    // never owed: the stored legacy total is kept exactly.
    expect(sameFees.grandTotal).toBe(290);
    // Legacy GST stays inclusive/informational — never re-added.
    expect(sameFees.taxes).toBe(13.81);
    expect(sameFees.taxModel).toBeUndefined();

    const reQuoted = resumeDisplayTotals(
      stored,
      readyFees({
        orderType: "delivery",
        packagingFee: 10,
        deliveryFee: 30,
        deliveryQuoteId: "q_legacy",
        expiresAt: NOW + 60_000,
      }),
      "delivery",
      NOW,
    );
    // Only the ₹10 courier delta moves the legacy total.
    expect(reQuoted.grandTotal).toBe(300);
    expect(reQuoted.taxes).toBe(13.81);
  });

  it("ignores a quote issued for a DIFFERENT order type", () => {
    const totals = totalsFromOrder(
      order({
        fulfillment: "takeaway",
        totals: {
          subtotal: 100,
          itemDiscount: 0,
          promoDiscount: 0,
          taxes: 0,
          cgst: 0,
          sgst: 0,
          gstRate: 0.05,
          deliveryFee: 0,
          packingFee: 0,
          grandTotal: 100,
          currency: "INR",
        },
      }),
    );

    // A delivery quote (courier fare + its packaging) must not price a takeaway
    // order.
    const displayed = resumeDisplayTotals(
      totals,
      readyFees({
        orderType: "delivery",
        packagingFee: 15,
        deliveryFee: 49,
        deliveryQuoteId: "q_wrong_mode",
        expiresAt: NOW + 60_000,
      }),
      "takeaway",
      NOW,
    );
    expect(displayed).toBe(totals);
    expect(displayed.grandTotal).toBe(100);
  });

  it("ignores an expired quote", () => {
    const totals = totalsFromOrder(exclusiveOrder());
    const displayed = resumeDisplayTotals(
      totals,
      readyFees({
        packagingFee: 20,
        deliveryQuoteId: "q_expired",
        expiresAt: NOW - 1_000,
      }),
      "takeaway",
      NOW,
    );
    expect(displayed).toBe(totals);
  });
});

describe("resumedOrderGstIsExclusive — the stamp decides, not the rows", () => {
  it("is exclusive when totals carry the stamp", () => {
    expect(resumedOrderGstIsExclusive(exclusiveOrder(), totalsFromOrder(exclusiveOrder()))).toBe(
      true,
    );
  });

  it("is exclusive when the server pricing carries the stamp even if totals do not", () => {
    const legacyTotals = totalsFromOrder(
      order({
        totals: { subtotal: 100, grandTotal: 100 },
        pricing: { taxModel: "exclusive" },
      } as never),
    );
    expect(
      resumedOrderGstIsExclusive(
        order({
          totals: { subtotal: 100, grandTotal: 100 },
          pricing: { taxModel: "exclusive" },
        } as never),
        legacyTotals,
      ),
    ).toBe(true);
  });

  it("is inclusive for a legacy order with no stamp anywhere", () => {
    const legacy = order({ totals: { subtotal: 199, taxes: 9.48, grandTotal: 199 } });
    expect(resumedOrderGstIsExclusive(legacy, totalsFromOrder(legacy))).toBe(false);
  });
});
