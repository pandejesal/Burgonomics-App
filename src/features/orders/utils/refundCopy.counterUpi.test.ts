/**
 * Counter-UPI cancellation copy is selected on the SERVER's receipt stamp and
 * refund markers only. These tests pin the paid shape that the grace card
 * relies on and the pending/returned split — no gateway refund may be claimed.
 */
import { describe, expect, it } from "vitest";
import type { Order } from "../models";
import { orderPaymentState } from "./paymentState";
import {
  COUNTER_UPI_CANCEL_PENDING_COPY,
  COUNTER_UPI_RETURN_COMPLETED_COPY,
  COUNTER_UPI_RETURN_PENDING_COPY,
  counterUpiReturnState,
  isPaidCounterUpiOrder,
} from "./refundCopy";

const counterUpiOrder = (payment: Record<string, unknown> = {}, refundStatus?: string) =>
  ({
    id: "ord_counter",
    status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
    payment: { method: "upi", label: "Paid at counter", status: "completed", ...payment },
    receiptEvidence: {
      kind: "counter_upi",
      paise: 19900,
      stampedAtMs: 1763800000000,
      by: "server",
    },
    counterUpiCollectedPaise: 19900,
    ...(refundStatus === undefined ? {} : { refundStatus }),
  }) as unknown as Order;

describe("counter-UPI paid shape", () => {
  it("orderPaymentState reads the till-completed UPI tender as paid", () => {
    const order = counterUpiOrder();
    expect(orderPaymentState(order)).toBe("paid");
    expect(isPaidCounterUpiOrder(order)).toBe(true);
  });

  it("keeps the pending review state pending, with no gateway claim or amount", () => {
    const order = counterUpiOrder({ refundStatus: "PENDING_APPROVAL" });
    expect(counterUpiReturnState(order)).toBe("pending");
    expect(COUNTER_UPI_CANCEL_PENDING_COPY).toBe(
      `Order cancelled. ${COUNTER_UPI_RETURN_PENDING_COPY}`,
    );
    expect(COUNTER_UPI_CANCEL_PENDING_COPY).toContain(
      "returned at the counter once the store confirms",
    );
    expect(COUNTER_UPI_CANCEL_PENDING_COPY).not.toMatch(/refund|bank|card|upi app|₹|\d/i);
  });

  it.each(["REFUNDED", "COMPLETED", "refunded", "completed"])(
    "treats payment.refundStatus %s as returned at the counter",
    (status) => {
      expect(counterUpiReturnState(counterUpiOrder({ refundStatus: status }))).toBe("returned");
    },
  );

  it.each(["REFUNDED", "COMPLETED", "refunded", "completed"])(
    "treats order-level refundStatus %s as returned at the counter",
    (status) => {
      expect(counterUpiReturnState(counterUpiOrder({}, status))).toBe("returned");
    },
  );

  it("treats a server refunded payment status as returned", () => {
    expect(counterUpiReturnState(counterUpiOrder({ status: "refunded" }))).toBe("returned");
    expect(COUNTER_UPI_RETURN_COMPLETED_COPY).toBe(
      "Your counter UPI payment has been returned at the counter.",
    );
    expect(COUNTER_UPI_RETURN_COMPLETED_COPY).not.toMatch(/refund|bank|card|upi app|₹|\d/i);
  });

  it("an unfinished cancellation with no completion stamp stays pending", () => {
    expect(counterUpiReturnState(counterUpiOrder())).toBe("pending");
  });

  const otherTenders: Array<[string, Record<string, unknown>]> = [
    ["online paid order without evidence", { payment: { method: "online", status: "paid" } }],
    ["cash order without evidence", { payment: { method: "cod", status: "paid" } }],
    ["unpaid order without evidence", { payment: { method: "online", status: "failed" } }],
  ];
  it.each(otherTenders)("leaves %s on the existing copy path", (_label, overrides) => {
    const order = { ...counterUpiOrder(), ...overrides } as Order;
    delete (order as unknown as Record<string, unknown>).receiptEvidence;
    expect(isPaidCounterUpiOrder(order)).toBe(false);
    expect(counterUpiReturnState(order)).toBeNull();
  });
});
