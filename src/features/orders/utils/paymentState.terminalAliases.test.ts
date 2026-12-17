/**
 * Regression: terminal aliases and attempt anchoring.
 * Flat-string completed/refunded orders must never read unpaid/payable;
 * a fresh attempt anchor outranks a stale sibling "failed" label; and the
 * receipt summary must withhold its total for every cancelled wire shape.
 */
import { describe, expect, it } from "vitest";
import type { Order } from "../models";
import { cancelledOrFailedKind, displayOrderStatus, orderPaymentState } from "./paymentState";
import { resolveReceiptMoney } from "./receiptMoney";

const NOW = Date.parse("2026-12-13T12:00:00.000Z");
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();

function makeOrder(overrides: Record<string, unknown> = {}): Order {
  const payment = {
    method: "online",
    label: "Pay Online",
    status: "pending",
    ...((overrides.payment as Record<string, unknown> | undefined) ?? {}),
  };
  return {
    id: "ord_alias",
    shortCode: "BG-ALIAS",
    status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
    fulfillment: "takeaway",
    placedAt: iso(3_600_000),
    payment,
    totals: { grandTotal: 100 },
    ...overrides,
  } as unknown as Order;
}

describe("flat-string / alias completed terminals are paid, never payable", () => {
  it.each(["COMPLETED", "delivered", " Picked_Up "])("flat status %j reads paid", (status) => {
    expect(orderPaymentState(makeOrder({ status }), NOW)).toBe("paid");
  });

  it("flat COMPLETED keeps honest completed meta for display", () => {
    expect(displayOrderStatus(makeOrder({ status: "COMPLETED" }), NOW)).toEqual({
      code: "COMPLETED",
      label: "Completed",
      kind: "completed",
      terminal: true,
    });
  });

  it("REFUNDED order code (flat or meta, terminal flag absent) reads paid", () => {
    expect(orderPaymentState(makeOrder({ status: "REFUNDED" }), NOW)).toBe("paid");
    expect(
      orderPaymentState(
        makeOrder({
          status: { code: "REFUNDED", label: "Refunded", kind: "unknown", terminal: false },
        }),
        NOW,
      ),
    ).toBe("paid");
  });

  it("completed kind is read case-insensitively", () => {
    expect(
      orderPaymentState(
        makeOrder({
          status: { code: "DONE", label: "Done", kind: "Completed", terminal: false },
        }),
        NOW,
      ),
    ).toBe("paid");
  });

  it('one-L kind "canceled" is a cancelled terminal', () => {
    const order = makeOrder({
      status: { code: "CLOSED", label: "Closed", kind: "canceled", terminal: false },
    });
    expect(cancelledOrFailedKind(order)).toBe("cancelled");
    expect(orderPaymentState(order, NOW)).toBe("not_payable");
  });
});

describe("fresh attempt anchor outranks a stale sibling failed label", () => {
  it("fresh lastAttemptAt + failed/pending siblings reads confirming", () => {
    const order = makeOrder({
      payment: {
        method: "online",
        label: "Pay Online",
        status: "failed",
        lastAttemptAt: iso(5_000),
      },
      paymentStatus: "pending",
    });
    expect(orderPaymentState(order, NOW)).toBe("confirming");
  });

  it("stale attempt + failed sibling still reads unpaid", () => {
    const order = makeOrder({
      payment: {
        method: "online",
        label: "Pay Online",
        status: "failed",
        lastAttemptAt: iso(3_600_000),
      },
      paymentStatus: "pending",
    });
    expect(orderPaymentState(order, NOW)).toBe("unpaid");
  });
});

describe("receipt summary withholds the total for every cancelled shape", () => {
  it.each([
    ["flat string CANCELLED", "CANCELLED"],
    ["flat string CANCELED", "CANCELED"],
    [
      "meta code CANCELED with unknown kind",
      { code: "CANCELED", label: "Update in progress", kind: "unknown", terminal: false },
    ],
  ])("%s", (_label, status) => {
    const money = resolveReceiptMoney(makeOrder({ status }));
    expect(money.source).toBe("cancelled");
    expect(money.total).toBeNull();
  });

  it("accepts a top-level capturedAmountPaise matching the server stamp", () => {
    const order = {
      id: "ord_top_capture",
      status: { code: "DELIVERED", label: "Delivered", kind: "completed", terminal: true },
      fulfillment: "takeaway",
      items: [{ name: "Hero Burger", quantity: 1, unitPrice: 259 }],
      totals: { subtotal: 259, taxes: 0, grandTotal: 259 },
      pricing: {
        foodSubtotal: 259,
        packagingFee: 0,
        deliveryFee: 0,
        gst: 0,
        discount: 0,
        loyaltyDiscount: 0,
        grandTotal: 259,
      },
      payment: { method: "upi", status: "paid" },
      capturedAmountPaise: 25900,
      receiptEvidence: { kind: "capture", paise: 25900, stampedAtMs: 1763800000000, by: "server" },
    } as unknown as Order;
    const money = resolveReceiptMoney(order);
    expect(money.source).toBe("capture");
    expect(money.totalLabel).toBe("Total Amount Paid");
    expect(money.total).toBe(259);
  });
});
