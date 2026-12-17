/**
 * The durable do-not-pay guard may only be released on proof that no money
 * moved. These cases pin the shared server-order proof used by /checkout and
 * /payment: the expiry sweep's cancelled-unpaid shape releases, while any
 * capture/authorization/payment-id/reconciliation marker keeps the guard.
 */
import { describe, expect, it } from "vitest";
import { isServerPaidRecoveryOrder, isServerOrderProvenUncaptured } from "./paymentRecovery";

const liveOrder = (over: Record<string, any> = {}) => ({
  id: "ord_proof",
  status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
  payment: { method: "online", label: "Pay Online", status: "pending" },
  reconciliation: null,
  ...over,
});

const terminalOrder = (over: Record<string, any> = {}) => ({
  id: "ord_proof",
  status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
  payment: { method: "online", label: "Pay Online", status: "pending" },
  reconciliation: null,
  ...over,
});

describe("isServerOrderProvenUncaptured", () => {
  it("releases on a failed payment with no money marker", () => {
    expect(isServerOrderProvenUncaptured(liveOrder({ payment: { status: "failed" } }))).toBe(true);
    // Also when the wire carries the status on the top-level / dotted field.
    expect(isServerOrderProvenUncaptured(liveOrder({ payment: {}, paymentStatus: "failed" }))).toBe(
      true,
    );
    expect(
      isServerOrderProvenUncaptured(liveOrder({ payment: {}, "payment.status": "failed" })),
    ).toBe(true);
  });

  it("keeps the guard while the order is live/payable even with no ids", () => {
    expect(isServerOrderProvenUncaptured(liveOrder())).toBe(false);
  });

  it("releases when a terminal order's payment has no money marker", () => {
    expect(isServerOrderProvenUncaptured(terminalOrder())).toBe(true);
    // Terminal through the flat string / kind / terminal flag shapes.
    expect(isServerOrderUncapturedWith({ status: "CANCELLED" })).toBe(true);
    expect(isServerOrderUncapturedWith({ status: { code: "X", kind: "cancelled" } })).toBe(true);
    expect(isServerOrderUncapturedWith({ status: { code: "X", terminal: true } })).toBe(true);
  });

  it("never releases on captured/authorized/awaiting-capture/paid/refunded statuses", () => {
    for (const status of [
      "captured",
      "authorized",
      "awaiting_capture",
      "paid",
      "completed",
      "processing",
      "refunded",
    ]) {
      expect(isServerOrderProvenUncaptured(terminalOrder({ payment: { status } })), status).toBe(
        false,
      );
    }
    // A sibling top-level status that disagrees is still money truth.
    expect(
      isServerOrderProvenUncaptured(
        terminalOrder({ payment: { status: "pending" }, paymentStatus: "authorized" }),
      ),
    ).toBe(false);
  });

  it("never releases while a transaction/payment id exists anywhere", () => {
    expect(
      isServerOrderProvenUncaptured(
        terminalOrder({ payment: { status: "pending", transactionId: "pay_1" } }),
      ),
    ).toBe(false);
    expect(
      isServerOrderProvenUncaptured(
        terminalOrder({ payment: { status: "pending", razorpayPaymentId: "pay_1" } }),
      ),
    ).toBe(false);
    expect(
      isServerOrderProvenUncaptured(
        terminalOrder({ payment: { status: "pending" }, razorpayPaymentId: "pay_1" }),
      ),
    ).toBe(false);
    expect(
      isServerOrderProvenUncaptured(
        terminalOrder({ payment: { status: "pending" }, transactionId: "pay_1" }),
      ),
    ).toBe(false);
    expect(
      isServerOrderProvenUncaptured(
        terminalOrder({ payment: { status: "pending" }, "payment.razorpayPaymentId": "pay_1" }),
      ),
    ).toBe(false);
    // Even the failed branch keeps this guard.
    expect(
      isServerOrderProvenUncaptured(
        liveOrder({ payment: { status: "failed", transactionId: "pay_1" } }),
      ),
    ).toBe(false);
  });

  it("never releases over a captured amount or a server capture channel", () => {
    expect(
      isServerOrderProvenUncaptured(
        terminalOrder({ payment: { status: "pending", capturedAmountPaise: 5000 } }),
      ),
    ).toBe(false);
    expect(
      isServerOrderProvenUncaptured(
        terminalOrder({ payment: { status: "pending" }, capturedAmountPaise: 5000 }),
      ),
    ).toBe(false);
    expect(isServerOrderProvenUncaptured(terminalOrder({ paymentChannel: "razorpay" }))).toBe(
      false,
    );
  });

  it("never releases over a reconciliation marker (nested or dotted)", () => {
    expect(
      isServerOrderProvenUncaptured(terminalOrder({ reconciliation: { state: "payment_review" } })),
    ).toBe(false);
    expect(
      isServerOrderProvenUncaptured(terminalOrder({ "reconciliation.state": "payment_review" })),
    ).toBe(false);
    // The failed branch keeps it too.
    expect(
      isServerOrderProvenUncaptured(
        liveOrder({ payment: { status: "failed" }, reconciliation: { state: "payment_review" } }),
      ),
    ).toBe(false);
  });

  it("keeps the guard for a fresh verify attempt and lets a stale one age out", () => {
    const now = Date.now();
    expect(
      isServerOrderProvenUncaptured(
        terminalOrder({
          paymentAttempt: { status: "verifying", startedAt: now - 1_000 },
        }),
        now,
      ),
    ).toBe(false);
    expect(
      isServerOrderProvenUncaptured(
        terminalOrder({
          paymentAttempt: { status: "verifying", startedAt: now - 20 * 60_000 },
        }),
        now,
      ),
    ).toBe(true);
    // Unreadable start time fails closed.
    expect(
      isServerOrderProvenUncaptured(
        terminalOrder({ paymentAttempt: { status: "verifying" } }),
        now,
      ),
    ).toBe(false);
  });

  it("fails closed on unreadable input", () => {
    expect(isServerOrderProvenUncaptured(null)).toBe(false);
    expect(isServerOrderProvenUncaptured(undefined)).toBe(false);
  });
});

function isServerOrderUncapturedWith(order: Record<string, any>): boolean {
  const base = terminalOrder();
  return isServerOrderProvenUncaptured({
    ...base,
    ...order,
    status: order.status,
  });
}

/**
 * The complementary lane: the legacy recovery path (no persisted gateway
 * proof) releases the do-not-pay guard only on server-owned paid truth. The
 * nested `payment.status` is client-written on legacy documents, so it may not
 * stand alone.
 */
describe("isServerPaidRecoveryOrder", () => {
  const legacy = (over: Record<string, any> = {}) => ({
    id: "ord_legacy",
    status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
    payment: { method: "online", label: "Pay Online", status: "pending" },
    reconciliation: null,
    ...over,
  });

  it("trusts the webhook's order-level completed status", () => {
    expect(
      isServerPaidRecoveryOrder(
        legacy({ paymentStatus: "completed", payment: { status: "pending" } }),
      ),
    ).toBe(true);
    expect(
      isServerPaidRecoveryOrder(
        legacy({ "payment.status": "captured", capturedAmountPaise: 25_900 }),
      ),
    ).toBe(true);
  });

  it("refuses a bare nested payment.status 'paid' (client-written)", () => {
    expect(isServerPaidRecoveryOrder(legacy({ payment: { status: "paid" } }))).toBe(false);
    expect(isServerPaidRecoveryOrder(legacy({ payment: { status: "completed" } }))).toBe(false);
  });

  it("accepts a nested paid label only when a captured amount corroborates it", () => {
    expect(
      isServerPaidRecoveryOrder(
        legacy({ payment: { status: "paid", capturedAmountPaise: 25_900 } }),
      ),
    ).toBe(true);
    expect(isServerPaidRecoveryOrder(legacy({ payment: { status: "pending" } }))).toBe(false);
  });

  it("fails closed on unreadable input", () => {
    expect(isServerPaidRecoveryOrder(null)).toBe(false);
    expect(isServerPaidRecoveryOrder(undefined)).toBe(false);
  });
});
