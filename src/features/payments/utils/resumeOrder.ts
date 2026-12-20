/**
 * CUS-16 follow-up: "Complete payment" on an unpaid order opens
 * `/payment?orderId=…`. The cart is normally empty by then (the customer paid
 * for the order from history, or a reload dropped the local cart), so that
 * screen must work from the ORDER DOCUMENT, never the cart.
 *
 * This module is the single, DOM-free decision table for what that screen may
 * offer. It exists so the money branches are unit-tested: an already-paid,
 * cancelled, expired, cash or foreign order must never present a payable
 * button, and an unreadable document must never be presented as "nothing to
 * pay" either.
 */
import type { Order } from "@/features/orders/models";
import { orderPayableAmount } from "@/features/orders/models";
import { cancelledOrFailedKind, orderPaymentState } from "@/features/orders/utils/paymentState";

export type ResumableOrderState =
  /** No readable document for this id under this account. */
  | { kind: "missing" }
  /** Settled: the server already recorded the payment. */
  | { kind: "paid" }
  /** Cancelled/failed/expired/held: nothing may be paid against it. */
  | { kind: "blocked"; reason: "expired" | "cancelled" | "failed" | "review" }
  /** A cash / pay-at-store order, which is not an online payment. */
  | { kind: "cash" }
  /** Nothing left to charge (fully discounted): no gateway order may exist. */
  | { kind: "zero_due" }
  /** Unpaid and still payable. */
  | { kind: "payable" };

/** The server's own cancellation reason for an abandoned unpaid order. */
export const PAYMENT_NOT_COMPLETED_REASON = "payment_not_completed";

function cancellationReason(order: Order): string {
  const raw = (order as Order & { cancellationReason?: unknown }).cancellationReason;
  return typeof raw === "string" ? raw.trim().toLowerCase() : "";
}

/** Sellable unpaid online order, or a typed reason it cannot be paid. */
export function classifyResumableOrder(order: Order | null): ResumableOrderState {
  if (!order) return { kind: "missing" };

  // Legacy shapes included: a FLAT STRING `status` ("CANCELED"/"FAILED")
  // has no `.code`, and the one-L alias resolves to kind "unknown" — both
  // are terminal and must never be payable. `cancelledOrFailedKind` reads
  // every shape; the explicit code read below keeps REFUNDED blocked too.
  const rawStatus = (order as Order & Record<string, unknown>).status;
  const code = (
    typeof rawStatus === "string"
      ? rawStatus
      : typeof (rawStatus as { code?: unknown } | undefined)?.code === "string"
        ? ((rawStatus as { code: string }).code as string)
        : ""
  )
    .trim()
    .toUpperCase();
  const terminalKind = cancelledOrFailedKind(order);

  // A captured payment parked for review must never be offered for payment
  // again: the money may already be with us. This check deliberately runs
  // BEFORE the cancellation branch — a cancelled order whose late capture was
  // parked still has money attached, and the customer must be told not to pay
  // again rather than "this order was cancelled". The marker is server-written
  // and survives while support reconciles.
  const reconciliation = (order as Order & { reconciliation?: { state?: unknown } }).reconciliation;
  const reconState =
    typeof reconciliation?.state === "string" ? reconciliation.state.trim().toLowerCase() : "";
  if (reconState && reconState !== "none" && reconState !== "resolved") {
    return { kind: "blocked", reason: "review" };
  }

  // Terminal next, BEFORE the payment state: a cancelled order carrying a
  // captured/completed marker still reads "paid" from `orderPaymentState`
  // (the refund/history truth), which would tell this screen "settled —
  // nothing to do" instead of "this order is dead". Terminal wins here.
  if (terminalKind === "cancelled" || code === "REFUNDED") {
    return {
      kind: "blocked",
      reason: cancellationReason(order) === PAYMENT_NOT_COMPLETED_REASON ? "expired" : "cancelled",
    };
  }
  if (terminalKind === "failed") {
    return { kind: "blocked", reason: "failed" };
  }

  const state = orderPaymentState(order);
  // Explicit not-payable signal (generic terminal codes the alias reads
  // above do not name): fail closed, never payable.
  if (state === "not_payable") {
    return {
      kind: "blocked",
      reason: terminalKind === "cancelled" ? "cancelled" : "failed",
    };
  }
  if (state === "paid") return { kind: "paid" };
  if (state === "cash") return { kind: "cash" };
  // Authorized / awaiting-capture money is already held by the gateway and can
  // still capture later, so this screen must not mint a second payment for it.
  // Treat it like a payment under review: "do not pay again".
  if (state === "confirming") return { kind: "blocked", reason: "review" };
  // A document with no readable total cannot be billed: `orderPayableAmount`
  // returns null for an absent totals object, an absent grandTotal, and a
  // non-finite or negative one. Never present any of those as payable (the
  // payment screen would display a fabricated ₹0 bill and ask the gateway for
  // a zero-amount order) and never as zero-due either (W20-R1 F01, W30-R1 P3).
  const payable = orderPayableAmount(order);
  if (payable === null) return { kind: "blocked", reason: "failed" };
  // A zero-payable order has nothing to charge: the gateway refuses amount
  // <= 0, and the payment repository treats that refusal as proven pre-gateway
  // and marks the order payment-failed. Never resume it as payable.
  if (payable === 0) return { kind: "zero_due" };
  // "unpaid" is the only state that may be paid from this screen.
  return { kind: "payable" };
}

/** Server refusals that mean this order can never take a payment again. */
const TERMINAL_REFUSALS = new Set([
  "ORDER_TERMINAL",
  "ORDER_ALREADY_PAID",
  "ORDER_NOT_FOUND",
  "ORDER_NOT_OWNED",
]);

export function isTerminalResumeRefusal(code?: string | null): boolean {
  return typeof code === "string" && TERMINAL_REFUSALS.has(code);
}
