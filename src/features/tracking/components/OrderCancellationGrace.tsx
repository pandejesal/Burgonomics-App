import React, { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { Timer, XCircle, Phone, MessageCircle } from "lucide-react";

import type { Order } from "@/features/orders/models";
import { orderPaymentState } from "@/features/orders/utils/paymentState";
import {
  COUNTER_UPI_CANCEL_PENDING_COPY,
  COUNTER_UPI_RETURN_PENDING_COPY,
  isPaidCounterUpiOrder,
} from "@/features/orders/utils/refundCopy";
import { ordersService } from "@/features/orders/services/ordersService";
import { useStorePhone } from "@/features/orders/hooks/useStorePhone";
import { isSafeTelNumber } from "@/shared/utils/urlSafety";

/** Free-cancellation window (seconds) after an order is placed. */
const GRACE_SECONDS = 60;

interface OrderCancellationGraceProps {
  order: Order;
  onCancelled?: () => void;
}

/**
 * Whole seconds elapsed since an ISO timestamp; `null` when the timestamp is
 * missing or unparseable.
 *
 * Returning 0 here used to mean "placed just now", which granted a full 60s
 * cancellation window off a timestamp we could not read. Unknown placement time
 * must not buy grace — it lands in the call-the-store branch instead, matching
 * the route-level `CancellationGraceCard`.
 */
function secondsSince(iso?: string): number | null {
  if (!iso) return null;
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return null;
  return Math.max(0, Math.floor((Date.now() - at) / 1000));
}

/** Lowercased status code — codes are opaque (`string & {}`) so we match loosely. */
function statusIs(order: Order, ...codes: string[]): boolean {
  const code = (order.status?.code ?? "").toLowerCase();
  return codes.includes(code);
}

/** Digits only, with a 10-digit Indian local number lifted to E.164 `91…`. */
function toWhatsAppNumber(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  if (digits.length === 10) return `91${digits}`;
  return digits;
}

export function OrderCancellationGrace({ order, onCancelled }: OrderCancellationGraceProps) {
  // 1. Ticking elapsed-seconds counter, anchored on placedAt (createdAt fallback).
  const anchoredAt = useMemo(() => {
    const fallback = (order as Order & { createdAt?: string }).createdAt;
    return order.placedAt || fallback;
  }, [order.placedAt, order]);

  const [elapsed, setElapsed] = useState<number | null>(() => secondsSince(anchoredAt));
  const [isCancelling, setIsCancelling] = useState(false);

  useEffect(() => {
    setElapsed(secondsSince(anchoredAt));
    const id = window.setInterval(() => setElapsed(secondsSince(anchoredAt)), 1000);
    return () => window.clearInterval(id);
  }, [anchoredAt]);

  // No readable placement time → no countdown and no free-cancel grant.
  const hasPlacementTime = elapsed !== null;
  const remaining = elapsed !== null ? Math.max(0, GRACE_SECONDS - elapsed) : 0;

  const cancellableStatus = statusIs(order, "placed", "pending");
  const supportStatus = statusIs(order, "preparing", "accepted", "confirmed");

  // 2. Inside the grace window on a still-cancellable status → countdown banner.
  const showCountdown = hasPlacementTime && cancellableStatus && remaining > 0;

  // A captured online payment changes what this card may promise: the server
  // queues a PENDING refund that staff must approve, so a paid order must
  // never claim an automatic refund. Unpaid / cash orders keep today's copy.
  // The helper's legacy fallback reads a missing payment block and any
  // unrecognised status as "paid", so "paid" copy additionally requires an
  // explicit captured/completed status; anything else stays unresolved and
  // must never render paid (or free-refund) copy.
  const paymentState = orderPaymentState(order);
  const paymentStatus =
    typeof order.payment?.status === "string" ? order.payment.status.trim().toLowerCase() : "";
  const paymentMethod =
    typeof order.payment?.method === "string" ? order.payment.method.trim().toLowerCase() : "";
  const isCashLikePayment =
    paymentMethod === "cod" ||
    paymentMethod === "cash" ||
    paymentStatus === "cash_pending" ||
    paymentStatus === "pay_at_store";
  const hasConfirmedPaidStatus =
    paymentStatus === "paid" ||
    paymentStatus === "completed" ||
    paymentStatus === "captured" ||
    paymentStatus === "refunded";
  const isPaidOnline = paymentState === "paid" && hasConfirmedPaidStatus && !isCashLikePayment;
  // A counter-UPI walk-in is paid at the till with no gateway capture. The
  // store returns that money at the counter; never promise a refund to the
  // original method or call this a free cancellation.
  const counterUpiPaid = isPaidCounterUpiOrder(order);
  const isPaymentUnresolved =
    !counterUpiPaid &&
    !isCashLikePayment &&
    !isPaidOnline &&
    (paymentState === "confirming" || (paymentState === "paid" && !hasConfirmedPaidStatus));

  const handleCancel = useCallback(async () => {
    if (isCancelling) return;
    setIsCancelling(true);
    try {
      const res = await ordersService.cancelOrder(order.id);
      // F1 — a success envelope is only proof when it carries the cancelled
      // order. `ok(null)` used to mean "cache miss, nothing sent"; treating it
      // as success toasted "Order cancelled" for an order the server never saw.
      if (!res.success) {
        toast.error(res.error.message || "Could not cancel the order. Please call the store.");
        return;
      }
      if (!res.data) {
        toast.error(
          "We couldn't confirm the cancellation — please check the order status or call the store.",
        );
        return;
      }
      toast.success(
        counterUpiPaid
          ? COUNTER_UPI_CANCEL_PENDING_COPY
          : isPaidOnline
            ? "Order cancelled. Any payment will be refunded once the store confirms."
            : isPaymentUnresolved
              ? "Order cancelled. We're confirming your payment — please don't pay again."
              : "Order cancelled. Any payment is being refunded to the original method.",
      );
      onCancelled?.();
    } catch {
      toast.error("Could not cancel the order. Please call the store.");
    } finally {
      setIsCancelling(false);
    }
  }, [isCancelling, isPaidOnline, isPaymentUnresolved, counterUpiPaid, order.id, onCancelled]);

  // 3. Window closed (or kitchen already accepted) → help / support CTAs.
  const showSupport = !showCountdown && (remaining === 0 || supportStatus || !cancellableStatus);

  // Snapshot first, outlet directory as the honest fallback (a blank snapshot
  // used to kill this button); the hook's order is stable across renders.
  const resolvedStorePhone = useStorePhone(order);
  const storePhone = resolvedStorePhone?.trim() ?? "";
  const canCall = isSafeTelNumber(storePhone);
  const waNumber = canCall ? toWhatsAppNumber(storePhone) : "";
  const waHref = waNumber
    ? `https://wa.me/${waNumber}?text=${encodeURIComponent(
        `Hi, I need help with my order ${order.shortCode || order.id}.`,
      )}`
    : undefined;

  // Terminal states where neither cancel nor "cancellation?" copy applies.
  // (Guard placed after all hooks to keep hook order stable across renders.)
  if (order.status?.terminal && statusIs(order, "cancelled", "failed")) return null;

  if (showCountdown) {
    const pct = Math.round((remaining / GRACE_SECONDS) * 100);
    // The 1s countdown must stay out of every live region: a ticking
    // role="status" would make AT speak every second for a full minute and
    // bury all other output. The state itself is announced once, below.
    return (
      <div className="space-y-4 rounded-3xl border border-divider bg-surface p-5 text-text shadow-md">
        <p role="status" aria-live="polite" aria-atomic="true" className="sr-only">
          {counterUpiPaid
            ? "Cancellation is available. Cancel order."
            : isPaymentUnresolved
              ? "Cancellation is available. We're confirming your payment — please don't pay again."
              : "Free cancellation is open. Cancel order."}
        </p>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <div className="grid h-9 w-9 place-items-center rounded-xl bg-primary/10 text-primary-text motion-safe:animate-pulse">
              <Timer className="h-4 w-4" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <span className="block text-sm font-semibold text-text">
                {isPaidOnline || counterUpiPaid || isPaymentUnresolved
                  ? "Cancellation available for "
                  : "Free cancellation for "}
                <span className="tabular-nums">0:{String(remaining).padStart(2, "0")}</span> more
              </span>
              <span className="block text-sm leading-relaxed text-text-secondary">
                {counterUpiPaid
                  ? `Cancel now — ${COUNTER_UPI_RETURN_PENDING_COPY}`
                  : isPaidOnline
                    ? "Cancel now — any payment will be refunded once the store confirms."
                    : isPaymentUnresolved
                      ? "Cancel now — we're confirming your payment with the bank. Please don't pay again."
                      : "Cancel now — any payment is refunded to the original method."}
              </span>
            </div>
          </div>

          <button
            type="button"
            onClick={handleCancel}
            disabled={isCancelling}
            aria-busy={isCancelling}
            className="flex min-h-11 shrink-0 items-center gap-1.5 rounded-xl bg-primary px-4 py-2.5 text-sm font-semibold text-primary-foreground shadow-xs transition-colors hover:bg-primary-hover active:scale-95 cursor-pointer disabled:opacity-60 disabled:cursor-wait"
          >
            <XCircle className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{isCancelling ? "Cancelling…" : "Cancel Order"}</span>
          </button>
        </div>

        {/* Animated grace-window progress bar. */}
        <div
          className="h-1.5 w-full overflow-hidden rounded-full border border-divider bg-bg-secondary"
          aria-hidden="true"
        >
          <div
            className="h-full rounded-full bg-success transition-[width] duration-1000 ease-linear motion-reduce:transition-none"
            style={{ width: `${pct}%` }}
          />
        </div>
      </div>
    );
  }

  if (showSupport) {
    return (
      <div className="space-y-3 rounded-3xl border border-divider bg-surface p-5 text-text shadow-md">
        <span className="block type-title-large text-text">Need help or cancellation?</span>
        <span className="block text-sm leading-relaxed text-text-secondary">
          {hasPlacementTime
            ? "The free-cancellation window has closed — our team can still assist you."
            : "We couldn't confirm when this order was placed, so the free-cancellation window can't be verified here — our team can still assist you."}
        </span>

        <div className="flex flex-wrap items-center gap-2.5 border-t border-divider pt-3">
          {canCall ? (
            <a
              href={`tel:${storePhone}`}
              className="flex min-h-11 flex-1 items-center justify-center gap-1.5 rounded-xl border border-divider bg-bg-secondary py-2.5 text-sm font-semibold text-text transition-colors hover:bg-surface"
            >
              <Phone className="h-3.5 w-3.5 text-primary-text" aria-hidden="true" />
              <span>Call Store</span>
            </a>
          ) : (
            <span className="flex-1 text-center text-sm italic text-text-secondary">
              Store phone unavailable
            </span>
          )}

          {waHref ? (
            <a
              href={waHref}
              target="_blank"
              rel="noopener noreferrer"
              className="flex min-h-11 flex-1 items-center justify-center gap-1.5 rounded-xl border border-divider bg-bg-secondary py-2.5 text-sm font-semibold text-text transition-colors hover:bg-surface"
            >
              <MessageCircle className="h-3.5 w-3.5 text-[#25D366]" aria-hidden="true" />
              <span>WhatsApp Support</span>
            </a>
          ) : (
            <span className="flex-1 text-center text-sm italic text-text-secondary">
              WhatsApp unavailable
            </span>
          )}
        </div>
      </div>
    );
  }

  return null;
}

export default OrderCancellationGrace;
