/**
 * Post-gateway payment recovery — the single decision + copy layer shared by
 * `src/routes/payment.tsx` and `src/routes/checkout.tsx` (A08 B1/B9, lane C01).
 *
 * Money-safety rules encoded here (pure: no stores, no network, no side
 * effects, so every branch is unit-testable):
 *
 * - Only a code the SERVER proved non-captured via a live gateway fetch may
 *   drive `markPaymentFailed` (kind "uncaptured"). Signature failures
 *   (`INVALID_SIGNATURE` / `VERIFICATION_FAILED` / `SIGNATURE_MISMATCH`) prove
 *   an HMAC mismatch and nothing about capture state (A08 B1), so they fall
 *   through to reconciliation.
 * - `PAYMENT_NOT_CAPTURED` (`awaiting_capture`) proves non-capture, but a held
 *   authorization can still capture later — no new payment is offered
 *   automatically; it reconciles too (A08 P4).
 * - Every other post-gateway outcome — HTTP 503, unknown server codes, an
 *   unverified 200, an exhausted 202 retry, a thrown finalize — returns kind
 *   "reconciliation". The caller must persist the uid-scoped reconciliation
 *   record, set `reconciliationPending`, show the recovery panel (payment id +
 *   do-not-pay-again + support), and must NEVER mark the order failed, clear
 *   the cart, navigate to confirmation, or offer a new payment.
 */
import type { ApiResult } from "@/core/network/http";
import type { PaymentVerification } from "@/features/payments/models";
import { isUncapturedPaymentError } from "@/features/payments/services/paymentsService";
import type { Order } from "@/features/orders/models";
import {
  orderPaymentState,
  PAYMENT_VERIFYING_MARKER_TTL_MS,
} from "@/features/orders/utils/paymentState";

/** Reconciliation reasons that have recovery-panel copy (and vice versa). */
export type RecoveryReason =
  "PAYMENT_SYNC_PENDING" | "TRANSFER_IN_PROGRESS" | "ORDER_TERMINAL" | "PAYMENT_NOT_CAPTURED";

export type VerifyOutcome =
  | { kind: "verified"; verification: PaymentVerification }
  | {
      kind: "uncaptured";
      /** Server code that proved non-capture. */
      code: string;
      message: string;
      /** True only when a fresh attempt cannot double-charge. */
      retryable: boolean;
      internalOrderId: string;
      paymentId?: string;
    }
  | {
      kind: "reconciliation";
      reason: RecoveryReason;
      /** Server code behind the reason (support/telemetry reference). */
      serverCode: string;
      message: string;
      paymentId?: string;
      internalOrderId: string | null;
      gatewayOrderId: string | null;
    };

/**
 * Uncaptured codes where a fresh attempt is NOT safe: the payment does not
 * belong to this order / was already settled, so re-running checkout would
 * charge again for something that already happened. (Signature codes used to
 * sit here; they no longer reach this branch at all.)
 */
const NON_RETRYABLE_UNCAPTURED = new Set<string>();

/**
 * Gateway failure codes that PROVE the attempt was declined: no authorization
 * was created, so no capture can follow and a retry cannot double-charge.
 *
 * Deliberately tiny. Razorpay's generic `PAYMENT_FAILED` (the adapter's
 * fallback when the provider sends no code), transport errors and unknown
 * codes prove nothing about capture state: an authorization may be held, or
 * the success callback may have been lost after money moved. Those must go
 * through reconciliation instead of re-arming PAY.
 */
const PROVEN_GATEWAY_DECLINE_CODES = new Set([
  "PAYMENT_DECLINED",
  "PAYMENT_NOT_AUTHORIZED",
  "CARD_DECLINED",
  "INVALID_CARD",
]);

export function isProvenGatewayDecline(code: unknown): boolean {
  return typeof code === "string" && PROVEN_GATEWAY_DECLINE_CODES.has(code.trim().toUpperCase());
}

/**
 * Pre-modal checkout failures: the Razorpay modal never opened, so NO payment
 * attempt, UPI authorization or signature callback could exist beyond the
 * draft order intent. Deliberately ONLY `SDK_LOAD_FAILED` — generic network
 * or gateway codes after a modal opened still prove nothing about capture and
 * must continue through reconciliation.
 */
export function isPreModalCheckoutError(code: unknown): boolean {
  return code === "SDK_LOAD_FAILED";
}

/** sessionStorage key shared with the adapter's pre-open marker write. */
const OPEN_MODAL_MARKER_KEY = "burg.rzp.openModal";

export interface OpenModalMarker {
  gatewayOrderId: string;
  at: number;
  internalOrderId?: string;
  uid?: string;
}

export interface RazorpayRedirectParams {
  orderId: string;
  paymentId: string;
  signature: string;
}

/**
 * Removes the WebView OS-kill breadcrumb after an interrupted modal session has
 * settled or been promoted to durable reconciliation.
 */
export function clearOpenModalMarker(): void {
  if (typeof sessionStorage === "undefined") return;
  try {
    sessionStorage.removeItem(OPEN_MODAL_MARKER_KEY);
  } catch {
    // Storage unavailable — best-effort cleanup.
  }
}

/**
 * Extracts and consumes signed Razorpay redirect callback query parameters
 * (`razorpay_payment_id`, `razorpay_order_id`, `razorpay_signature`) left by
 * mobile browser / UPI / 3DS redirect flows, stripping only those gateway params
 * from the URL while preserving route search parameters like `orderId`.
 */
export function consumeRazorpayRedirectParams(): RazorpayRedirectParams | null {
  if (typeof window === "undefined") return null;
  try {
    const search = window.location?.search ?? "";
    if (!search) return null;
    const params = new URLSearchParams(search);
    const paymentId = params.get("razorpay_payment_id")?.trim() ?? "";
    const orderId = params.get("razorpay_order_id")?.trim() ?? "";
    const signature = params.get("razorpay_signature")?.trim() ?? "";
    if (!paymentId || !orderId || !signature) return null;

    params.delete("razorpay_payment_id");
    params.delete("razorpay_order_id");
    params.delete("razorpay_signature");
    const nextSearch = params.toString();
    const pathname = window.location.pathname || "/";
    const hash = window.location.hash || "";
    const nextUrl = `${pathname}${nextSearch ? `?${nextSearch}` : ""}${hash}`;
    try {
      window.history?.replaceState?.(window.history.state, "", nextUrl);
    } catch {
      // Some WebView / synthetic DOM contexts disallow replaceState.
    }
    return { orderId, paymentId, signature };
  } catch {
    return null;
  }
}

/**
 * Best-effort WebView OS-kill breadcrumb. The adapter writes this before
 * `rzp.open()` and removes it on first settle (`handler`, `payment.failed`,
 * `ondismiss`), so a surviving record after a process restart means the app
 * died while the modal was open. Stale/unreadable entries are removed here and
 * never returned as live evidence.
 */
export function consumeStaleOpenModalMarker(maxAgeMs = 30 * 60 * 1000): OpenModalMarker | null {
  if (typeof sessionStorage === "undefined") return null;
  try {
    const raw = sessionStorage.getItem(OPEN_MODAL_MARKER_KEY);
    if (!raw) return null;
    let parsed: Partial<OpenModalMarker> | null = null;
    try {
      parsed = JSON.parse(raw) as Partial<OpenModalMarker> | null;
    } catch {
      parsed = null;
    }
    const at = typeof parsed?.at === "number" && Number.isFinite(parsed.at) ? parsed.at : 0;
    if (
      !parsed ||
      typeof parsed.gatewayOrderId !== "string" ||
      !parsed.gatewayOrderId ||
      at <= 0 ||
      Date.now() - at > maxAgeMs
    ) {
      sessionStorage.removeItem(OPEN_MODAL_MARKER_KEY);
      return null;
    }
    const internalOrderId =
      typeof parsed.internalOrderId === "string" && parsed.internalOrderId.trim()
        ? parsed.internalOrderId.trim()
        : undefined;
    const uid =
      typeof parsed.uid === "string" && parsed.uid.trim() ? parsed.uid.trim() : undefined;
    return {
      gatewayOrderId: parsed.gatewayOrderId,
      at,
      ...(internalOrderId ? { internalOrderId } : {}),
      ...(uid ? { uid } : {}),
    };
  } catch {
    return null;
  }
}

export function isRecoveryReason(code: unknown): code is RecoveryReason {
  return (
    code === "PAYMENT_SYNC_PENDING" ||
    code === "TRANSFER_IN_PROGRESS" ||
    code === "ORDER_TERMINAL" ||
    code === "PAYMENT_NOT_CAPTURED"
  );
}

/**
 * Decide what a verify result means for money safety. `paymentId` is the
 * gateway id from the checkout callback — the only id that is safe to render
 * (signatures are never stored, logged or echoed here).
 */
export function resolveVerifyOutcome(input: {
  verify: ApiResult<PaymentVerification>;
  internalOrderId?: string | null;
  gatewayOrderId?: string | null;
  paymentId?: string;
}): VerifyOutcome {
  const { verify } = input;
  const internalOrderId = input.internalOrderId ?? null;
  const gatewayOrderId = input.gatewayOrderId ?? null;
  const paymentId =
    input.paymentId ?? (verify.success ? verify.data.paymentId : undefined) ?? undefined;

  if (verify.success && verify.data.verified) {
    return { kind: "verified", verification: verify.data };
  }

  // A 200 envelope without a verified payload is NOT a success and NOT a
  // failure we can prove — it is an unknown post-gateway outcome.
  const serverCode = verify.success ? "VERIFICATION_FAILED" : verify.error.code;
  const message = verify.success ? "Payment verification failed." : verify.error.message;

  // A reconciliation outcome is always fail-closed for the UI: callers set
  // `failure.retryable = false`, so no new payment can be offered from it.
  const reconcile = (reason: RecoveryReason): VerifyOutcome => ({
    kind: "reconciliation",
    reason,
    serverCode,
    message,
    paymentId,
    internalOrderId,
    gatewayOrderId,
  });

  // Verified money, split still running (HTTP 202, bounded same-request
  // retry already exhausted inside paymentsService).
  if (serverCode === "TRANSFER_IN_PROGRESS") return reconcile("TRANSFER_IN_PROGRESS");
  // Money already settled for an existing order: recovery is "open the order",
  // never "pay again".
  if (serverCode === "ORDER_TERMINAL") return reconcile("ORDER_TERMINAL");
  // Proven non-capture, but an authorization may be held — no automatic re-pay.
  if (serverCode === "PAYMENT_NOT_CAPTURED") return reconcile("PAYMENT_NOT_CAPTURED");

  if (internalOrderId && isUncapturedPaymentError(serverCode)) {
    return {
      kind: "uncaptured",
      code: serverCode,
      message,
      retryable: !NON_RETRYABLE_UNCAPTURED.has(serverCode),
      internalOrderId,
      paymentId,
    };
  }

  // Everything else (503, unknown codes, bad signature, unverified 200):
  // unknown capture state → persist reconciliation, never fail the order.
  return reconcile("PAYMENT_SYNC_PENDING");
}

interface RecoveryCopy {
  title: string;
  body: string;
}

/**
 * Honest copy per recovery reason. No raw server/gateway text (P1-8), no
 * "no money has been charged" claim, and every string carries the
 * do-not-pay-again instruction the old spinner was missing (A08 B9).
 */
const RECOVERY_COPY: Record<RecoveryReason, RecoveryCopy> = {
  PAYMENT_SYNC_PENDING: {
    title: "Payment not confirmed yet",
    body: "We could not confirm this payment yet. Do not pay again. Check My Orders or contact support with the payment reference below.",
  },
  TRANSFER_IN_PROGRESS: {
    title: "Payment processing",
    body: "Your payment is still being processed. Do not pay again. Check My Orders for confirmation or contact support if it remains pending.",
  },
  ORDER_TERMINAL: {
    title: "Order needs review",
    body: "This order can no longer be confirmed by this payment attempt. Do not pay again. Check My Orders for its current status or contact support.",
  },
  PAYMENT_NOT_CAPTURED: {
    title: "Payment not completed",
    body: "Your payment has not been captured, but your bank may show a pending authorization. Do not pay again until its status is resolved. Contact support with the payment reference below.",
  },
};

/** Copy used by the rendered recovery panel and by its toast/message text. */
export function describePaymentRecovery(reason: RecoveryReason): RecoveryCopy {
  return RECOVERY_COPY[reason];
}

/**
 * Maps the server-written order marker (`order.reconciliation`, A08 B5) onto the
 * closest EXISTING recovery reason.
 *
 * Why a mapping and not new copy: the marker's `reason` is ops vocabulary
 * (`confirm_amount_mismatch`, `capture_on_cancelled_order`) and must never be
 * shown to a customer as-is, and inventing a second set of customer strings for
 * the same situations would drift from these. An unknown or absent reason
 * degrades to the sync-pending copy ("do not pay again"), which is the honest
 * instruction whenever we cannot say more.
 */
export function recoveryReasonForOrderMarker(reason?: string | null): RecoveryReason {
  switch (reason) {
    case "capture_on_cancelled_order":
    case "capture_on_refunded_order":
      return "ORDER_TERMINAL";
    default:
      return "PAYMENT_SYNC_PENDING";
  }
}

// ---------------------------------------------------------------------------
// Durable-guard release proof (read-only server order)
// ---------------------------------------------------------------------------

/**
 * Payment states that mean money moved or is held. `pending`/`failed` are the
 * only "nothing was taken" states; any other status is treated as ambiguous by
 * the identity guard below.
 */
const MONEY_MOVED_OR_HELD_STATUSES = new Set([
  "paid",
  "completed",
  "captured",
  "authorized",
  "awaiting_capture",
  "authorized_pending_capture",
  "processing",
  "refunded",
  "partially_refunded",
]);

const TERMINAL_ORDER_CODES = new Set(["CANCELLED", "CANCELED", "FAILED", "REFUNDED"]);
const TERMINAL_ORDER_KINDS = new Set(["cancelled", "failed"]);

function normalizeField(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function isPositiveAmount(value: unknown): boolean {
  const amount =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim()
        ? Number(value)
        : NaN;
  return Number.isFinite(amount) && amount > 0;
}

function paymentBlockOf(order: Record<string, any>): Record<string, any> {
  const block = order.payment;
  return block && typeof block === "object" && !Array.isArray(block)
    ? (block as Record<string, any>)
    : {};
}

/**
 * A fresh server `verifying` marker means a confirm is in flight RIGHT NOW.
 * Mirrors the server's own TTL so a crashed verify ages out instead of
 * wedging the guard forever; an unreadable start time fails closed.
 */
function hasFreshVerifyingAttempt(order: Record<string, any>, nowMs: number): boolean {
  const attempt = order.paymentAttempt;
  if (!attempt || typeof attempt !== "object" || Array.isArray(attempt)) return false;
  const record = attempt as Record<string, unknown>;
  if (normalizeField(record.status) !== "verifying") return false;
  const startedAt = Number(record.startedAt);
  if (!Number.isFinite(startedAt) || startedAt <= 0) return true;
  return nowMs - startedAt < PAYMENT_VERIFYING_MARKER_TTL_MS;
}

/** Terminal/cancelled order status, in the shapes the app has stored. */
function isTerminalOrder(order: Record<string, any>): boolean {
  const status = order.status;
  const meta =
    status && typeof status === "object" && !Array.isArray(status)
      ? (status as Record<string, any>)
      : {};
  const rawCode = typeof status === "string" ? status : meta.code;
  const code = normalizeField(rawCode).toUpperCase();
  const kind = normalizeField(meta.kind);
  if (meta.terminal === true || order.terminal === true) return true;
  if (TERMINAL_ORDER_CODES.has(code)) return true;
  if (TERMINAL_ORDER_KINDS.has(kind)) return true;
  return false;
}

/**
 * True when the SERVER order proves this gateway attempt captured nothing, so
 * the durable do-not-pay guard may be released:
 *
 *  - the payment is stamped `failed` (the server's own non-capture outcome),
 *    or
 *  - the order is terminal/cancelled AND the payment carries no
 *    captured/authorized/awaiting-capture/paid status, no transaction or
 *    payment id and no reconciliation marker.
 *
 * Any money marker anywhere (status, captured amount, gateway id, server
 * capture channel, reconciliation, late-capture or a fresh verify attempt)
 * keeps the guard: the outcome is ambiguous and belongs to support. A live or
 * payable order without such a marker is not terminal, so it keeps it too.
 * Unreadable input returns false (stay blocked).
 */
export function isServerOrderProvenUncaptured(
  order: Record<string, any> | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (!order || typeof order !== "object") return false;
  const payment = paymentBlockOf(order);
  const statuses = [payment.status, order["payment.status"], order.paymentStatus]
    .map(normalizeField)
    .filter(Boolean);
  if (statuses.some((status) => MONEY_MOVED_OR_HELD_STATUSES.has(status))) return false;
  const paymentIds = [
    payment.transactionId,
    payment.razorpayPaymentId,
    payment.paymentId,
    payment.gatewayPaymentId,
    order["payment.transactionId"],
    order["payment.razorpayPaymentId"],
    order["payment.paymentId"],
    order.transactionId,
    order.razorpayPaymentId,
    order.paymentId,
  ];
  if (paymentIds.some((id) => typeof id === "string" && id.trim() !== "")) return false;
  const capturedAmounts = [
    payment.capturedAmountPaise,
    order.capturedAmountPaise,
    order["payment.capturedAmountPaise"],
  ];
  if (capturedAmounts.some(isPositiveAmount)) return false;
  if (normalizeField(order.paymentChannel) === "razorpay") return false;
  if (order.reconciliation !== null && order.reconciliation !== undefined) return false;
  if (order["reconciliation.state"] !== null && order["reconciliation.state"] !== undefined) {
    return false;
  }
  if (order.paymentLateCapture || order.unpaidExpiryBlockedCapture) return false;
  if (hasFreshVerifyingAttempt(order, nowMs)) return false;
  if (statuses.includes("failed")) return true;
  return isTerminalOrder(order);
}

/** Order-level statuses a webhook/backend writes when money was captured. */
const SERVER_PAID_ORDER_STATUSES = new Set(["completed", "captured"]);

/**
 * True when the SERVER order proves the attempt was paid — the legacy recovery
 * lane where the persisted gateway proof is gone.
 *
 * Two shapes count, and nothing else does:
 *
 *  - an ORDER-LEVEL `paymentStatus` / dotted `payment.status` of
 *    `completed`/`captured` together with a server-stamped
 *    `capturedAmountPaise > 0` (the webhook's own paid truth), or
 *  - whatever `orderPaymentState` reads from the server-owned fields, with the
 *    nested `payment.status` removed first (that field is client-writable on
 *    legacy documents).
 *
 * The nested block is written by the placement draft on the client, so a bare
 * `payment.status: "paid"` must NEVER release the do-not-pay guard: a
 * hand-edited local document would otherwise clear it while the gateway
 * outcome is still unknown. Order-level statuses and a captured amount are
 * server-stamped, so those are safe to trust.
 */
export function isServerPaidRecoveryOrder(order: Record<string, any> | null | undefined): boolean {
  if (!order || typeof order !== "object") return false;
  const payment = paymentBlockOf(order);
  const captured =
    isPositiveAmount(payment.capturedAmountPaise) ||
    isPositiveAmount(order.capturedAmountPaise) ||
    isPositiveAmount(order["payment.capturedAmountPaise"]);
  const orderLevelStatuses = [order.paymentStatus, order["payment.status"]]
    .map(normalizeField)
    .filter(Boolean);
  if (captured && orderLevelStatuses.some((status) => SERVER_PAID_ORDER_STATUSES.has(status))) {
    return true;
  }
  // Judge the remaining server-owned evidence (order-level statuses, captured
  // amounts, terminal completion) without the untrusted nested status.
  const serverOnly = { ...order, payment: { ...payment, status: undefined } };
  return orderPaymentState(serverOnly as unknown as Order) === "paid";
}
