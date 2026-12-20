import * as React from "react";
import { selectIsAuthenticated, useAuthStore } from "@/features/auth/state/authStore";
import type { Order } from "@/features/orders/models";
import { orderPaymentState } from "@/features/orders/utils/paymentState";
import { normalizeStatusCode } from "@/features/orders/utils/orderStatusEngine";
import { retrieveDeliveryCode } from "../services/deliveryCodeService";

/**
 * Canonical active-delivery codes. Every raw code is folded through
 * `normalizeStatusCode` before the lookup, so CONFIRMED/ACCEPTED/ORDER_PLACED
 * key as PLACED and KITCHEN_PREPARING as PREPARING instead of each spelling
 * needing its own entry. Terminal/refund/cancel codes are deliberately absent;
 * the negative gates below still run for all of them.
 */
const ACTIVE_DELIVERY_STATUSES = new Set([
  "PLACED",
  "PREPARING",
  "READY",
  "READY_FOR_PICKUP",
  "OUT_FOR_DELIVERY",
  "IN_TRANSIT",
]);

/** Backend refuses "not_requested"; it allows a partial refund to coexist. */
function hasRefundSignal(value: string | undefined): boolean {
  return !!value && !["none", "not_requested", "partially_refunded"].includes(value.toLowerCase());
}

/** Order-level capturable marker on a paise amount (number or numeric string). */
function hasPositivePaise(value: unknown): boolean {
  const amount =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim()
        ? Number(value)
        : NaN;
  return Number.isFinite(amount) && amount > 0;
}

/**
 * Paid truth the server writes outside the nested payment block (webhooks):
 * top-level/dotted `paymentStatus`, dotted `payment.status` and
 * `capturedAmountPaise` in every shape. Deliberately narrower than
 * `orderPaymentState === "paid"`: that helper also reads a nested
 * `payment.status: "completed"` and a refunded status as paid, which this
 * display gate must keep refusing (the pinned ineligible matrix).
 */
function hasOrderLevelPaidMarker(order: Order): boolean {
  const raw = order as Order & Record<string, unknown>;
  const payment = order.payment as (Order["payment"] & Record<string, unknown>) | undefined;
  const markers = [raw.paymentStatus, raw["payment.status"]].map((value) =>
    typeof value === "string" ? value.trim().toLowerCase() : "",
  );
  if (
    markers.some((marker) => marker === "paid" || marker === "captured" || marker === "completed")
  )
    return true;
  return (
    hasPositivePaise(raw.capturedAmountPaise) ||
    hasPositivePaise(payment?.capturedAmountPaise) ||
    hasPositivePaise(raw["payment.capturedAmountPaise"])
  );
}

/** Eligibility is a display gate, never payment/ownership proof; the endpoint rechecks both. */
export function DeliveryCodeCard({ order, orderId }: { order: Order; orderId: string }) {
  const uid = useAuthStore((s) => (selectIsAuthenticated(s) ? s.user?.id : null));
  const eligible =
    order.id === orderId &&
    order.fulfillment === "delivery" &&
    // COD / zero-due cash orders are never "paid" pre-handover, yet the
    // server mints the code for exactly that hand-over — accept the server
    // cash lane too. Webhook-paid orders keep their truth top-level
    // (`paymentStatus`/dotted status/captured amount) while the nested block
    // can still say pending, so the order-level markers count as well. The
    // endpoint rechecks eligibility either way.
    (order.payment?.status === "paid" ||
      orderPaymentState(order) === "cash" ||
      hasOrderLevelPaidMarker(order)) &&
    order.status?.terminal === false &&
    ACTIVE_DELIVERY_STATUSES.has(normalizeStatusCode(order.status?.code ?? "")) &&
    !["completed", "cancelled", "failed"].includes(order.status?.kind ?? "") &&
    !order.deliveryOtpConsumedAt &&
    !order.refundActiveClaim &&
    !order.refundClaimedAt &&
    !hasRefundSignal(order.refundStatus) &&
    !hasRefundSignal(order.payment?.refundStatus) &&
    !order.reconciliation &&
    // A code that was never minted in the versioned scheme can never be reopened.
    // Rendering the card for it only ever produced "this older order can't be
    // reopened", so gate on the server-written version instead of asking.
    order.deliveryOtpVersion === 2 &&
    // Backend also refuses once the courier lifecycle says the delivery is
    // over, even if the coarse status code is still OUT_FOR_DELIVERY.
    !["delivered", "cancelled", "canceled", "cancelling", "refunded"].includes(
      (order.deliveryStatus ?? "").toLowerCase(),
    ) &&
    !order.deliveredAt &&
    !order.cancelledAt &&
    !order.cancellationStatus;

  // Key BOTH identities: a new account viewing the same order must never inherit a code.
  // Removing the child also clears its memory synchronously for every ineligible render.
  return uid && eligible ? (
    <DeliveryCodeSession key={JSON.stringify([uid, orderId])} uid={uid} orderId={orderId} />
  ) : null;
}

type CodeState =
  | { status: "loading" }
  | { status: "ready"; code: string }
  | { status: "error"; legacy: boolean; retryable: boolean };

function DeliveryCodeSession({ uid, orderId }: { uid: string; orderId: string }) {
  const [attempt, setAttempt] = React.useState(0);
  const [state, setState] = React.useState<CodeState>({ status: "loading" });
  const warningId = React.useId();

  React.useEffect(() => {
    const controller = new AbortController();
    let ignored = false;
    setState({ status: "loading" });
    void retrieveDeliveryCode(orderId, uid, controller.signal)
      .then((result) => {
        if (ignored || controller.signal.aborted) return;
        setState(
          result.success
            ? { status: "ready", code: result.data.deliveryOtp }
            : {
                status: "error",
                legacy: result.error.code === "LEGACY_OTP_UNAVAILABLE",
                retryable: result.error.retryable === true,
              },
        );
      })
      .catch(() => {
        if (!ignored) setState({ status: "error", legacy: false, retryable: true });
      });
    return () => {
      ignored = true;
      controller.abort();
    };
  }, [uid, orderId, attempt]);

  return (
    <section
      aria-label="Delivery code"
      className="space-y-3 rounded-3xl border border-divider bg-surface p-5"
    >
      <h2 className="type-title-large text-text">Delivery code</h2>
      <p id={warningId} className="text-sm leading-relaxed text-text-secondary">
        Only share this code when your food arrives. Sharing it confirms delivery.
      </p>
      {state.status === "ready" ? (
        <p
          data-sensitive="delivery-code"
          aria-label={`Delivery handover code: ${state.code.split("").join(" ")}`}
          aria-describedby={warningId}
          className="select-text text-3xl font-semibold tracking-widest tabular-nums text-text"
        >
          {state.code}
        </p>
      ) : (
        <p
          role={state.status === "error" ? "alert" : "status"}
          className="text-sm leading-relaxed text-text-secondary"
        >
          {state.status === "loading"
            ? "Loading delivery code…"
            : state.legacy
              ? "The code for this older order can't be reopened. Contact the store for help with delivery."
              : "We couldn't load the delivery code. No code is shown until it is confirmed."}
        </p>
      )}
      {state.status === "error" && state.retryable && attempt < 2 && (
        <button
          type="button"
          onClick={() => {
            setState({ status: "loading" });
            setAttempt((value) => value + 1);
          }}
          className="min-h-11 min-w-11 cursor-pointer rounded-xl bg-primary px-4 py-2.5 text-sm font-semibold text-primary-foreground hover:bg-primary-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface"
        >
          Retry delivery code
        </button>
      )}
    </section>
  );
}
