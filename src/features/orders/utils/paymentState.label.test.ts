/**
 * W19-R1 F07: behavioural coverage for `paymentStatusLabel` (it had none) and
 * the refunded copy agreement with the status badge.
 *
 * The label is derived from `orderPaymentState`, never from the nested
 * `payment.status` alone: webhooks write paid truth top-level
 * (`paymentStatus`, dotted `payment.status`), so a disagreeing nested block
 * must never downgrade a server-paid order. A REFUNDED order keeps the
 * "Refunded" badge, so the payment line must say the same instead of "Paid".
 */
import { describe, expect, it } from "vitest";
import type { Order } from "../models";
import { orderPaymentState, paymentStatusLabel } from "./paymentState";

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
    id: "ord_label",
    shortCode: "BG-LABEL",
    status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
    fulfillment: "takeaway",
    placedAt: iso(30_000),
    payment,
    totals: { grandTotal: 100 },
    ...overrides,
  } as unknown as Order;
}

const CANCELLED = { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true };
const FAILED = { code: "FAILED", label: "Failed", kind: "failed", terminal: true };
const REFUNDED = { code: "REFUNDED", label: "Refunded", kind: "cancelled", terminal: true };

describe("cash tender labels", () => {
  it.each([
    [{ method: "cod", status: "cash_pending" }, "Cash Pending"],
    [{ method: "cod", status: "PAY_AT_STORE" }, "Pay at Store"],
    [{ method: "cod" }, "Cash"],
  ])("%j reads %j", (payment, label) => {
    expect(paymentStatusLabel(makeOrder({ payment }), {}, NOW)).toBe(label);
  });

  it("accepts per-screen wording overrides for the cash tenders", () => {
    const labels = {
      cashPending: "Cash on Delivery (Pending)",
      payAtStore: "Pay at Counter",
      cash: "Cash on Delivery",
    };
    expect(
      paymentStatusLabel(
        makeOrder({ payment: { method: "cod", status: "cash_pending" } }),
        labels,
        NOW,
      ),
    ).toBe("Cash on Delivery (Pending)");
    expect(
      paymentStatusLabel(
        makeOrder({ payment: { method: "cod", status: "pay_at_store" } }),
        labels,
        NOW,
      ),
    ).toBe("Pay at Counter");
    expect(paymentStatusLabel(makeOrder({ payment: { method: "cod" } }), labels, NOW)).toBe(
      "Cash on Delivery",
    );
  });
});

describe("paid and refunded copy", () => {
  it("reads Paid for a nested paid payment", () => {
    expect(paymentStatusLabel(makeOrder({ payment: { status: "paid" } }), {}, NOW)).toBe("Paid");
  });

  it("honours top-level paymentStatus when the nested block disagrees", () => {
    const order = makeOrder({ payment: { status: "pending" }, paymentStatus: "completed" });
    expect(orderPaymentState(order, NOW)).toBe("paid");
    expect(paymentStatusLabel(order, {}, NOW)).toBe("Paid");
  });

  it.each([
    ["nested payment.status", { payment: { status: "refunded" } }],
    ["top-level paymentStatus", { payment: { status: "paid" }, paymentStatus: "refunded" }],
    ["dotted payment.status", { payment: { status: "pending" }, "payment.status": "refunded" }],
  ])("reads Refunded for a refunded marker (%s)", (_label, overrides) => {
    expect(paymentStatusLabel(makeOrder(overrides), {}, NOW)).toBe("Refunded");
  });

  it("agrees with the badge on an order-level REFUNDED status with a paid payment", () => {
    const order = makeOrder({ status: REFUNDED, payment: { status: "paid" } });
    // The helper still reads the money as moved (paid) so refund paths keep
    // working, but the customer-facing line must match the "Refunded" badge.
    expect(orderPaymentState(order, NOW)).toBe("paid");
    expect(paymentStatusLabel(order, {}, NOW)).toBe("Refunded");
  });
});

describe("confirming, failed, awaiting and zero-payable", () => {
  it("reads Confirming payment for an authorized payment", () => {
    expect(paymentStatusLabel(makeOrder({ payment: { status: "authorized" } }), {}, NOW)).toBe(
      "Confirming payment",
    );
  });

  it("reads Confirming payment inside a fresh attempt window", () => {
    const order = makeOrder({
      payment: { status: "pending", lastAttemptAt: iso(5_000) },
    });
    expect(paymentStatusLabel(order, {}, NOW)).toBe("Confirming payment");
  });

  it("reads Payment Failed for a failed payment", () => {
    expect(paymentStatusLabel(makeOrder({ payment: { status: "failed" } }), {}, NOW)).toBe(
      "Payment Failed",
    );
  });
  it("reads Awaiting Payment for a pending order with money due", () => {
    expect(paymentStatusLabel(makeOrder(), {}, NOW)).toBe("Awaiting Payment");
  });

  it("reads No payment due for a zero-payable pending order", () => {
    const order = makeOrder({ totals: { grandTotal: 0 } });
    expect(orderPaymentState(order, NOW)).toBe("unpaid");
    expect(paymentStatusLabel(order, {}, NOW)).toBe("No payment due");
  });

  it.each([
    ["negative", { grandTotal: -50 }],
    ["NaN", { grandTotal: Number.NaN }],
    ["absent totals", undefined],
  ])("never reads No payment due for an unusable total (%s)", (_name, totals) => {
    // A negative/unreadable total is not PROVEN zero: clamping it to 0 used to
    // print "No payment due" for a document that cannot be paid.
    const order = makeOrder({ totals });
    expect(orderPaymentState(order, NOW)).toBe("unpaid");
    expect(paymentStatusLabel(order, {}, NOW)).toBe("Awaiting Payment");
  });
});

describe("not_payable terminal orders", () => {
  it("reads Not payable for a cancelled order with no captured money", () => {
    const order = makeOrder({ status: CANCELLED });
    expect(orderPaymentState(order, NOW)).toBe("not_payable");
    expect(paymentStatusLabel(order, {}, NOW)).toBe("Not payable");
  });

  it("reads Not payable for a failed order with no payment-failed marker", () => {
    const order = makeOrder({ status: FAILED });
    expect(orderPaymentState(order, NOW)).toBe("not_payable");
    expect(paymentStatusLabel(order, {}, NOW)).toBe("Not payable");
  });

  it("reads Payment Failed when the payment block itself failed", () => {
    const order = makeOrder({ status: FAILED, payment: { status: "failed" } });
    expect(orderPaymentState(order, NOW)).toBe("not_payable");
    expect(paymentStatusLabel(order, {}, NOW)).toBe("Payment Failed");
  });

  it("keeps Paid when a cancelled order carries a real capture marker", () => {
    // Counter-UPI till sale cancelled after completion: money moved.
    const order = makeOrder({ status: CANCELLED, payment: { status: "completed" } });
    expect(orderPaymentState(order, NOW)).toBe("paid");
    expect(paymentStatusLabel(order, {}, NOW)).toBe("Paid");
  });
});
