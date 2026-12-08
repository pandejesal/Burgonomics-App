/**
 * Cancel/refund copy for money paid at the till by UPI.
 *
 * A counter-UPI order has NO gateway capture: the store returns the money at
 * the counter. Only server-written fields select this copy, so no surface can
 * promise a card/bank/UPI-app refund, invent a timeline or print a refund
 * amount the client cannot corroborate. Online (Razorpay) copy is untouched.
 */
import type { Order } from "../models";
import { orderPaymentState } from "./paymentState";

export const COUNTER_UPI_RETURN_PENDING_COPY =
  "Your counter UPI payment will be returned at the counter once the store confirms.";

export const COUNTER_UPI_RETURN_COMPLETED_COPY =
  "Your counter UPI payment has been returned at the counter.";

export const COUNTER_UPI_CANCEL_PENDING_COPY = `Order cancelled. ${COUNTER_UPI_RETURN_PENDING_COPY}`;

interface ReceiptEvidence {
  kind?: unknown;
}

const normalized = (value: unknown): string =>
  typeof value === "string" ? value.trim().toLowerCase() : "";

/** The receipt stamp is server-owned; a payment label alone proves nothing. */
function hasCounterUpiEvidence(order: Order | null): boolean {
  const evidence = (order as unknown as { receiptEvidence?: ReceiptEvidence } | null)
    ?.receiptEvidence;
  return evidence?.kind === "counter_upi";
}

/**
 * The till payment is stamped `payment.status: "completed"` at order entry,
 * with no `paymentChannel`. `orderPaymentState` already reads that as paid;
 * the explicit status keeps this copy honest if that helper ever changes.
 */
export function isPaidCounterUpiOrder(order: Order | null): boolean {
  if (!hasCounterUpiEvidence(order)) return false;
  return orderPaymentState(order) === "paid" || normalized(order?.payment?.status) === "completed";
}

export type CounterUpiReturnState = "pending" | "returned";

/**
 * `PENDING_APPROVAL` is a human-review queue marker, not money returned.
 * Only an explicit server refund stamp may claim the money came back.
 */
export function counterUpiReturnState(order: Order | null): CounterUpiReturnState | null {
  if (!isPaidCounterUpiOrder(order)) return null;
  const paymentStatus = normalized(order?.payment?.status);
  const refundStatus = normalized(order?.payment?.refundStatus) || normalized(order?.refundStatus);
  if (refundStatus === "pending_approval" || refundStatus === "pending") return "pending";
  if (paymentStatus === "refunded" || refundStatus === "refunded" || refundStatus === "completed") {
    return "returned";
  }
  // A cancelled counter sale with no completion stamp is still under review.
  return "pending";
}
