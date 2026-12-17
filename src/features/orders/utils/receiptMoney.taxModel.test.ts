import { describe, expect, it } from "vitest";
import { resolveReceiptMoney } from "./receiptMoney";
import type { Order } from "../models";

/**
 * Exclusive-GST receipts: menu prices exclude GST, so the "GST (5%)" row is
 * an ADDED charge and the additive rows reconcile to the stored grandTotal.
 * Legacy orders stamped before the switch carry no `taxModel`; their GST
 * sat inside the prices, stays informational, and must never join the sum.
 */

const stamp = (paise: number) => ({
  kind: "capture",
  paise,
  stampedAtMs: 1763800000000,
  by: "server",
});

const additiveSum = (money: ReturnType<typeof resolveReceiptMoney>): number =>
  money.rows.reduce(
    (sum, row) => sum + (row.informational ? 0 : Math.round(row.amount * 100)),
    0,
  );

/** Server-stamped exclusive order: 100 food - 10 coupon + 4.50 + 15 + 0.75 GST = 110.25. */
const exclusiveOrder = () =>
  ({
    id: "ord_exclusive",
    shortCode: "BG-EXCL",
    status: { code: "DELIVERED", label: "Delivered", kind: "completed", terminal: true },
    fulfillment: "takeaway",
    items: [{ name: "Hero Burger", quantity: 1, unitPrice: 100 }],
    totals: { subtotal: 100, taxes: 5.25, grandTotal: 110.25 },
    pricing: {
      foodSubtotal: 100,
      discount: 10,
      loyaltyDiscount: 0,
      packagingFee: 15,
      deliveryFee: 0,
      gst: 5.25,
      foodGst: 4.5,
      packagingGst: 0.75,
      taxModel: "exclusive",
      grandTotal: 110.25,
    },
    couponCode: "SAVE10",
    payment: {
      method: "online",
      label: "Paid Online",
      status: "paid",
      capturedAmountPaise: 11025,
    },
    receiptEvidence: stamp(11025),
    placedAt: new Date("2026-12-01T10:00:00Z").toISOString(),
  }) as unknown as Order;

/** Pre-switch order: GST inside the prices, no taxModel anywhere. */
const legacyOrder = () =>
  ({
    id: "ord_legacy",
    shortCode: "BG-LEGACY",
    status: { code: "DELIVERED", label: "Delivered", kind: "completed", terminal: true },
    fulfillment: "delivery",
    items: [{ name: "Hero Burger", quantity: 1, unitPrice: 199 }],
    totals: { subtotal: 199, taxes: 9.48, packingFee: 0, deliveryFee: 0, grandTotal: 199 },
    payment: { method: "online", label: "Paid Online", status: "paid" },
    placedAt: new Date("2026-10-01T10:00:00Z").toISOString(),
  }) as unknown as Order;

describe("receiptMoney — exclusive GST is an added, reconciling charge", () => {
  it("prints GST (5%) as an additive row whose sum equals the grand total", () => {
    const money = resolveReceiptMoney(exclusiveOrder());

    expect(money.total).toBe(110.25);
    const gstRow = money.rows.find((row) => row.label === "GST (5%)");
    expect(gstRow).toBeTruthy();
    expect(gstRow!.informational).toBeUndefined();
    expect(gstRow!.amount).toBe(5.25);
    expect(money.rows.some((row) => row.label.startsWith("Incl. GST"))).toBe(false);
    // Rows reconcile: 100 - 10 + 15 + 5.25 = 110.25.
    expect(additiveSum(money)).toBe(Math.round(money.total! * 100));
  });

  it("keeps legacy inclusive GST informational and out of the sum", () => {
    const money = resolveReceiptMoney(legacyOrder());

    expect(money.total).toBe(199);
    const gstRow = money.rows.find((row) => row.label === "Incl. GST (5%)");
    expect(gstRow).toBeTruthy();
    expect(gstRow!.informational).toBe(true);
    expect(money.rows.some((row) => row.label === "GST (5%)")).toBe(false);
    expect(additiveSum(money)).toBe(Math.round(money.total! * 100));
  });

  it("treats a server-stamped order without taxModel as legacy inclusive", () => {
    const order = exclusiveOrder() as unknown as Record<string, any>;
    // Same numbers minus the exclusive stamp: GST must NOT join the sum, so
    // the candidate rows no longer reconcile and are withheld entirely.
    delete order.pricing.taxModel;
    delete order.pricing.foodGst;
    delete order.pricing.packagingGst;

    const money = resolveReceiptMoney(order as Order);
    expect(money.rows).toEqual([]);
    expect(money.total).toBe(110.25);
  });
});
