/**
 * Customer-facing payment state, derived from the SERVER's order document.
 *
 * A pending online order is not a confirmed order: Razorpay is opened only
 * after the server creates `orders/{id}` with `payment.status: "pending"`, so
 * closing the sheet leaves a real, unpaid order behind. Every status surface
 * must read this helper instead of `order.status` alone (CUS-16), otherwise the
 * customer is told the kitchen received an order it never got.
 */
import { orderPayableAmount, type Order, type OrderStatusMeta } from "../models";
import { resolveStatus } from "./orderStatusEngine";

/**
 * How long after a payment ATTEMPT an unpaid online order is still "being
 * confirmed". The gateway/webhook round trip is seconds; this window keeps a
 * customer who has just paid from being told their payment failed while it
 * lands. It is anchored on the attempt/open-intent timestamp (see
 * `paymentAttemptAnchorMs`), NEVER on `placedAt`: a fresh abandoned order
 * (<2m old, nobody attempted anything) must read "unpaid" — payable — not
 * "under review", and a slow payer whose attempt started long after
 * placement must still read "confirming" while that attempt lands.
 */
export const PAYMENT_CONFIRMING_WINDOW_MS = 2 * 60_000;

/**
 * The SERVER's own liveness window for the `paymentAttempt.status ===
 * "verifying"` marker (functions paymentGate `PAYMENT_ATTEMPT_MARKER_TTL_MS`).
 * While that marker is fresh an expiry sweep is refused, so the client must
 * not re-offer the pay CTA either — its narrower 2-minute window would tell a
 * slow payer their payment failed while the server still considers it live.
 */
export const PAYMENT_VERIFYING_MARKER_TTL_MS = 10 * 60_000;

/**
 * "not_payable" is the explicit terminal signal: a cancelled/failed order
 * with no captured money was never paid, and must not be reported as "paid"
 * (the old terminal fallback did exactly that). History surfaces keep their
 * own terminal copy via `displayOrderStatus`, which returns the order's own
 * meta for this state (synthesising an honest one only for the legacy
 * flat-string / one-L-alias shapes that carry no usable meta).
 */
export type CustomerPaymentState = "paid" | "cash" | "confirming" | "unpaid" | "not_payable";

const CASH_STATUSES = new Set(["cash_pending", "pay_at_store"]);
const PAID_STATUSES = new Set(["paid", "completed", "captured", "refunded"]);
const CONFIRMING_STATUSES = new Set(["authorized", "awaiting_capture"]);

/** Legacy one-L American spelling seen on old documents. */
const CANCELLED_CODES = new Set(["CANCELLED", "CANCELED"]);

function normalizeStatus(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

/**
 * The cancelled/failed kind of an order, read through every shape the wire
 * has used: the typed meta object, a legacy FLAT STRING `status`, and the
 * one-L `CANCELED` alias (which `resolveStatus` leaves kind "unknown" and
 * terminal false — it must still never be payable). Exported so the
 * resume-payment decision table reads the same truth.
 */
export function cancelledOrFailedKind(order: Order | null): "cancelled" | "failed" | null {
  const statusRaw: unknown = (order as (Order & Record<string, unknown>) | null)?.status;
  if (typeof statusRaw === "string") {
    const code = statusRaw.trim().toUpperCase();
    if (CANCELLED_CODES.has(code)) return "cancelled";
    if (code === "FAILED") return "failed";
    return null;
  }
  const meta = statusRaw as OrderStatusMeta | undefined;
  const kind = normalizeStatus(meta?.kind);
  if (kind === "cancelled" || kind === "canceled") return "cancelled";
  if (kind === "failed") return "failed";
  const code = typeof meta?.code === "string" ? meta.code.trim().toUpperCase() : "";
  if (CANCELLED_CODES.has(code)) return "cancelled";
  if (code === "FAILED") return "failed";
  return null;
}

/**
 * The status meta a surface may safely dereference (see
 * `./orderStatusMeta.ts`; re-exported here for existing callers).
 */
import { resolveOrderStatus } from "./orderStatusMeta";
export { resolveOrderStatus };

const COMPLETED_TERMINAL_CODES = new Set([
  "COMPLETED",
  "DELIVERED",
  "PICKED_UP",
  // A refunded order's money moved and came back: like a `refunded` payment
  // status it reads "paid" here (resumeOrder still blocks its code outright).
  "REFUNDED",
]);

function isCompletedTerminal(order: Order | null): boolean {
  const status = order?.status as OrderStatusMeta | string | undefined;
  if (!status) return false;
  // Legacy flat-string shapes carry the terminal code directly; they reached
  // the same settled truth as the meta object and must never read unpaid.
  if (typeof status === "string") {
    return COMPLETED_TERMINAL_CODES.has(status.trim().toUpperCase());
  }
  if (normalizeStatus(status.kind) === "completed") return true;
  const code = typeof status.code === "string" ? status.code.trim().toUpperCase() : "";
  return COMPLETED_TERMINAL_CODES.has(code);
}

/** Epoch ms / epoch s / ISO string / Firestore {seconds} shapes → ms, else null. */
function parseTimestampMs(value: unknown): number | null {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return null;
    return value < 1e11 ? value * 1000 : value;
  }
  if (typeof value === "string" && value.trim()) {
    const trimmed = value.trim();
    if (/^\d+(\.\d+)?$/.test(trimmed)) return parseTimestampMs(Number(trimmed));
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const seconds = record.seconds ?? record._seconds;
    if (typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0) {
      return seconds * 1000;
    }
    const toDate = record.toDate;
    if (typeof toDate === "function") {
      try {
        return parseTimestampMs((toDate as () => unknown).call(value));
      } catch {
        return null;
      }
    }
  }
  return null;
}

/**
 * The most recent payment-attempt / open-intent timestamp on the document,
 * when the server wrote one. The live writer stamps
 * `paymentAttempt: { status: "verifying", startedAt: <epoch ms> }` before
 * verify (functions paymentGate); older/flat shapes carry
 * `attemptAt`/`lastAttemptAt`/`openIntentAt`-style fields, top-level, nested
 * under `payment`, or dotted. `verifiedAt`/`paidAt` are last-resort attempt
 * evidence only: a confirm timestamp is itself when the attempt landed.
 */
function paymentAttemptAnchorMs(
  raw: (Order & Record<string, unknown>) | null,
  payment: (Order["payment"] & Record<string, unknown>) | undefined,
): number | null {
  const attempt = raw?.paymentAttempt;
  const attemptRecord =
    attempt && typeof attempt === "object" && !Array.isArray(attempt)
      ? (attempt as Record<string, unknown>)
      : undefined;
  const candidates: unknown[] = [
    attemptRecord?.startedAt,
    attemptRecord?.settledAt,
    raw?.paymentAttemptAt,
    raw?.lastPaymentAttemptAt,
    raw?.paymentLastAttemptAt,
    raw?.attemptAt,
    raw?.openIntentAt,
    raw?.paymentIntentAt,
    raw?.checkoutOpenedAt,
    raw?.gatewayOpenedAt,
    raw?.paymentOpenedAt,
    raw?.["paymentAttempt.startedAt"],
    raw?.["payment.attemptAt"],
    raw?.["payment.lastAttemptAt"],
    raw?.["payment.openIntentAt"],
    payment?.attemptAt,
    payment?.lastAttemptAt,
    payment?.paymentAttemptAt,
    payment?.openIntentAt,
    payment?.paymentIntentAt,
    payment?.checkoutOpenedAt,
    payment?.gatewayOpenedAt,
    payment?.paymentOpenedAt,
    payment?.startedAt,
    payment?.verifiedAt,
    payment?.paidAt,
  ];
  let latest: number | null = null;
  for (const candidate of candidates) {
    const ms = parseTimestampMs(candidate);
    if (ms !== null && (latest === null || ms > latest)) latest = ms;
  }
  return latest;
}

/**
 * The server's live "someone is paying right now" marker, read through every
 * shape the wire has used. True only for a fresh `verifying` attempt within
 * the server's own TTL, so a crashed verify ages out instead of wedging the
 * order as unpayable forever.
 */
function hasLiveVerifyingMarker(
  raw: (Order & Record<string, unknown>) | null,
  now: number,
): boolean {
  const attempt = raw?.paymentAttempt;
  const record =
    attempt && typeof attempt === "object" && !Array.isArray(attempt)
      ? (attempt as Record<string, unknown>)
      : undefined;
  const status = normalizeStatus(record?.status ?? raw?.["paymentAttempt.status"]);
  if (status !== "verifying") return false;
  const startedAt = parseTimestampMs(record?.startedAt ?? raw?.["paymentAttempt.startedAt"]);
  if (startedAt === null) return false;
  // A future timestamp (clock skew) reads as inside the window, never as dead.
  return now - startedAt < PAYMENT_VERIFYING_MARKER_TTL_MS;
}

function hasCapturedAmount(value: unknown): boolean {
  const amount =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim()
        ? Number(value)
        : NaN;
  return Number.isFinite(amount) && amount > 0;
}

export function orderPaymentState(
  order: Order | null,
  now: number = Date.now(),
): CustomerPaymentState {
  // The server's paid truth is not confined to the nested block: webhooks
  // write top-level `paymentStatus` (and dotted `payment.status`) and record
  // `capturedAmountPaise` (top-level, nested, or dotted). A sibling field
  // that disagrees must never downgrade those markers to "pending" — that
  // read as unpaid and offered a second pay CTA on a server-paid order.
  const raw = order as (Order & Record<string, unknown>) | null;
  const payment = order?.payment as (Order["payment"] & Record<string, unknown>) | undefined;
  const statuses = [
    normalizeStatus(payment?.status),
    normalizeStatus(raw?.paymentStatus),
    normalizeStatus(raw?.["payment.status"]),
  ];
  const method = normalizeStatus(payment?.method);
  const paymentChannel = normalizeStatus(raw?.paymentChannel);
  const terminalKind = cancelledOrFailedKind(order);

  // A missing document is never cash: with no order there is no cash marker
  // to read, so it falls through to the fail-closed default below. A
  // cancelled/failed order is likewise never the cash lane, even with a
  // stale cod/cash marker: terminal truth outranks the tender label.
  if (
    order &&
    !terminalKind &&
    (method === "cod" ||
      paymentChannel === "cash" ||
      statuses.some((status) => CASH_STATUSES.has(status)))
  )
    return "cash";

  // A REAL captured/completed marker is paid truth even on a cancelled
  // order (counter-UPI till sale, refunded capture): the money moved and
  // the refund copy paths depend on reading it as paid. This deliberately
  // precedes the terminal branch below — what must never happen is the
  // terminal branch INVENTING "paid" where no money marker exists.
  const captured =
    hasCapturedAmount(raw?.capturedAmountPaise) ||
    hasCapturedAmount(payment?.capturedAmountPaise) ||
    hasCapturedAmount(raw?.["payment.capturedAmountPaise"]);
  if (captured || statuses.some((status) => PAID_STATUSES.has(status))) return "paid";

  // Cancelled/failed (incl. legacy flat-string status and the CANCELED
  // alias): terminal, never payable, and NOT paid — no capture marker
  // above means no money is ours. Consumers gate pay CTAs on this signal;
  // history copy is preserved by `displayOrderStatus` below.
  if (terminalKind) return "not_payable";

  // A completed/delivered order keeps its historical "paid" reading: it
  // reached the terminal completed kind, and every surface treats it as
  // settled. (A completed COD order already returned "cash" above.)
  if (isCompletedTerminal(order)) return "paid";

  // Any other terminal order (unknown future terminal code) is settled and
  // must never be offered payment again — fail closed as not payable
  // rather than inventing "paid".
  if (order?.status?.terminal === true) return "not_payable";

  // Authorized / awaiting capture: money is held but NOT captured, so the
  // order is not paid and the customer must not be told to pay again.
  if (statuses.some((status) => CONFIRMING_STATUSES.has(status))) return "confirming";
  // A LIVE verify marker outranks any stale sibling status: the verify path
  // stamps this before touching the gateway, so a `failed` label left by an
  // earlier attempt must not re-arm the pay CTA while money may be moving.
  if (hasLiveVerifyingMarker(raw, now)) return "confirming";
  // Anchor on the payment attempt, not placement: with no fresh attempt
  // there is nothing in flight to confirm (a just-placed abandoned order
  // is simply unpaid/payable), and a fresh attempt on an old order is
  // confirming however long ago it was placed. Clock skew (attempt in
  // the future) reads as inside the window, never as failure. A fresh
  // anchor also outranks a STALE sibling "failed" label from an earlier
  // attempt: the 2-minute window exists exactly for the confirm lag.
  const anchor = paymentAttemptAnchorMs(raw, payment);
  if (anchor !== null && now - anchor < PAYMENT_CONFIRMING_WINDOW_MS) {
    return "confirming";
  }
  if (statuses.some((status) => status === "failed")) return "unpaid";

  if (statuses.some((status) => status === "pending")) {
    return "unpaid";
  }

  // Fail closed: an absent payment block or a status this build does not
  // model is NOT paid (previously both fell through to "paid"). The order
  // is shown as not paid so no surface claims the kitchen accepted it.
  return "unpaid";
}

/** Tender copy for the payment line; each screen keeps its own wording. */
export interface PaymentStatusLabels {
  cashPending: string;
  payAtStore: string;
  cash: string;
}

const DEFAULT_PAYMENT_STATUS_LABELS: PaymentStatusLabels = {
  cashPending: "Cash Pending",
  payAtStore: "Pay at Store",
  cash: "Cash",
};

/**
 * The customer-facing payment line shared by the order details and
 * confirmation screens. Derived from `orderPaymentState`, never from the
 * nested `payment.status` alone: webhooks write the paid truth top-level
 * (`paymentStatus`, dotted `payment.status`), so a nested "pending" that
 * disagrees must never downgrade a server-paid order to "Awaiting Payment".
 * Cash orders keep their existing tender labels (passed per screen).
 */
export function paymentStatusLabel(
  order: Order | null,
  labels: Partial<PaymentStatusLabels> = {},
  now: number = Date.now(),
): string {
  const copy = { ...DEFAULT_PAYMENT_STATUS_LABELS, ...labels };
  const state = orderPaymentState(order, now);
  const raw = order as (Order & Record<string, unknown>) | null;
  const payment = order?.payment as (Order["payment"] & Record<string, unknown>) | undefined;
  const statuses = [
    normalizeStatus(payment?.status),
    normalizeStatus(raw?.paymentStatus),
    normalizeStatus(raw?.["payment.status"]),
  ];
  const hasStatus = (value: string) => statuses.some((status) => status === value);

  if (state === "cash") {
    if (hasStatus("cash_pending")) return copy.cashPending;
    if (hasStatus("pay_at_store")) return copy.payAtStore;
    return copy.cash;
  }
  if (state === "paid") {
    // The status badge reads the order's own meta: a REFUNDED order shows the
    // "Refunded" badge even when the nested payment block still says paid.
    // The payment line must agree with it instead of claiming "Paid".
    const resolvedCode = String(resolveOrderStatus(order).code ?? "")
      .trim()
      .toUpperCase();
    return hasStatus("refunded") || resolvedCode === "REFUNDED" ? "Refunded" : "Paid";
  }
  if (state === "confirming") return "Confirming payment";
  if (state === "unpaid") {
    if (hasStatus("failed")) return "Payment Failed";
    return order && orderPayableAmount(order) === 0 ? "No payment due" : "Awaiting Payment";
  }
  // not_payable: a cancelled/failed order with no captured-money marker. The
  // status badge already names the terminal state; the payment line must not
  // imply money is still awaited.
  return hasStatus("failed") ? "Payment Failed" : "Not payable";
}

/**
 * The status a screen may show. Paid/cash/deep-linked-paid orders keep the
 * server meta exactly; unpaid and confirming orders get honest labels that
 * never claim the kitchen acknowledged the order. Not-payable terminal
 * orders ALSO keep their server meta — that is the backwards-compatible
 * history copy ("Cancelled"/"Failed") — synthesising an honest meta only
 * where the wire shape (flat string / CANCELED alias) carries none.
 */
export function displayOrderStatus(
  order: Order | null,
  now: number = Date.now(),
): OrderStatusMeta | null {
  if (!order) return null;
  const state = orderPaymentState(order, now);
  if (state === "unpaid") {
    return {
      code: "PAYMENT_UNPAID",
      label: "Payment not completed",
      kind: "failed",
      terminal: false,
    };
  }
  if (state === "confirming") {
    return {
      code: "PAYMENT_CONFIRMING",
      label: "Confirming payment",
      kind: "upcoming",
      terminal: false,
    };
  }
  if (state === "not_payable") {
    const kind = cancelledOrFailedKind(order);
    const rawStatus = (order as Order & Record<string, unknown>).status as OrderStatusMeta | string;
    if (kind && (typeof rawStatus === "string" || rawStatus?.kind !== kind)) {
      const code = (
        typeof rawStatus === "string"
          ? rawStatus
          : typeof rawStatus?.code === "string"
            ? rawStatus.code
            : kind
      )
        .trim()
        .toUpperCase();
      return {
        code,
        label: kind === "cancelled" ? "Cancelled" : "Failed",
        kind,
        terminal: true,
      };
    }
    // Normal meta (or a generic terminal code) keeps the server copy.
    if (typeof rawStatus === "string") {
      return {
        code: rawStatus.trim().toUpperCase(),
        label: rawStatus.trim(),
        kind: "unknown",
        terminal: true,
      };
    }
    return order.status;
  }
  // Paid/cash flat-string shapes carry no meta to hand back. Every flat
  // string resolves through the ONE status catalog instead of leaking the
  // raw string where consumers read `.label`/`.kind` (a paid order with
  // legacy status "PREPARING" used to render "Status unavailable"). The
  // catalog already knows the completed terminals (COMPLETED/DELIVERED/
  // PICKED_UP) and classifies REFUNDED as a cancelled terminal: a local
  // completed-map here used to paint a refunded order green (kind completed
  // -> success badge) against that catalog truth.
  const rawTerminalStatus = (order as unknown as { status?: unknown }).status;
  if (typeof rawTerminalStatus === "string") {
    return resolveStatus(rawTerminalStatus.trim().toUpperCase());
  }
  return order.status;
}
