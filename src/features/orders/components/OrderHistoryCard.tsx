import React, { useRef, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  RotateCcw,
  Navigation,
  FileText,
  Star,
  ChevronRight,
  Clock,
  Store,
  CheckCircle2,
  Sparkles,
} from "lucide-react";
import { formatINR } from "@/core/utils/format";
import { InvoiceDownloadButton } from "./InvoiceDownloadButton";
import { orderRepository } from "../repositories/OrderRepository";
import { ReorderDialogs } from "./ReorderDialogs";
import { useReorderItems } from "../hooks/useReorderItems";
import { displayOrderStatus, orderPaymentState, resolveOrderStatus } from "../utils/paymentState";
import { formatOrderTimestamp } from "../utils/orderDate";
import { persistRating, readSavedRating } from "../utils/ratingCache";
import type { Order } from "../models";

interface OrderHistoryCardProps {
  order: Order;
}

const RATING_TAGS = ["Hot & Fresh", "Crispy Buns", "Fast Delivery", "Great Packaging"];

const FULFILLMENT_LABELS: Record<string, string> = {
  delivery: "Delivery",
  takeaway: "Takeaway",
  dinein: "Dine-in",
};

const PAYMENT_METHOD_LABELS: Record<string, string> = {
  online: "Pay Online",
  razorpay: "Pay Online",
  cash: "Cash",
  cod: "Cash",
};

export function OrderHistoryCard({ order }: OrderHistoryCardProps) {
  const navigate = useNavigate();
  const {
    reorder,
    isReordering,
    outOfStockModal,
    confirmReorderRemaining,
    dismissOutOfStockModal,
    pendingConfirmation,
    confirmPendingReorder,
    cancelPendingReorder,
  } = useReorderItems();

  // Ratings are server-owned (POST /orders/rate). The on-device entry is only
  // an offline/optimistic cache: a fresh device drafts stars/tags into the
  // form, and ONLY a real 2xx flips the entry to sent — the visible success
  // copy must never claim the store received a rating that never left. The
  // key is uid-scoped and shared with the rate-order route (utils/ratingCache).
  const savedRating = readSavedRating(order.id);
  const [rating, setRating] = useState<number | null>(savedRating?.stars ?? null);
  const [selectedTags, setSelectedTags] = useState<string[]>(savedRating?.tags ?? []);
  const [ratingSubmitted, setRatingSubmitted] = useState(savedRating?.sent === true);
  const [ratingError, setRatingError] = useState<string | null>(null);
  const [isSubmittingRating, setIsSubmittingRating] = useState(false);
  // Synchronous double-tap guard: React state lands after the tick, so two
  // clicks in the same frame would both pass an `isSubmittingRating` check.
  const submittingRatingRef = useRef(false);

  // A malformed row can arrive without an id (or short code): never
  // dereference `id` unguarded here, the card must still render.
  const shortCode = order.shortCode || order.id?.slice(-6).toUpperCase() || "Order";
  // A legacy/malformed doc can carry no usable status: normalize before any
  // dereference so the history row renders instead of taking the screen down.
  const status = resolveOrderStatus(order);
  const isTerminal = status.terminal || status.kind === "completed" || status.kind === "cancelled";
  const statusCode = typeof order.status?.code === "string" ? order.status.code : "";
  // CUS-16: a pending online order is not confirmed. Derive the visible label
  // from the server's payment state; paid/cash orders keep their label.
  const paymentState = orderPaymentState(order);
  const statusLabel = displayOrderStatus(order)?.label || statusCode || "Status unavailable";
  const isCancelled = status.kind === "cancelled" || statusCode.toUpperCase().includes("CANCEL");
  // A FAILED order is terminal but is not a success: its tone must stay
  // error, never the terminal-success green (W19-R1 F03).
  const isFailed = status.kind === "failed";
  const isUnpaid = paymentState === "unpaid";
  // The rating form belongs to a meal that was actually completed: a failed,
  // cancelled or unpaid terminal order never gets "How was your meal?".
  const canRate = status.kind === "completed" && !isCancelled;

  // A legacy/malformed row can carry a missing or unparsable placedAt; the
  // helper returns "" instead of the literal "Invalid Date" the old
  // new Date(...).toLocaleDateString() painted.
  const dateFormatted = formatOrderTimestamp(order.placedAt, (date) =>
    date.toLocaleDateString("en-IN", {
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
    }),
  );

  const handleRate = (stars: number) => {
    setRating(stars);
  };

  const handleToggleTag = (tag: string) => {
    setSelectedTags((prev) =>
      prev.includes(tag) ? prev.filter((t) => t !== tag) : [...prev, tag],
    );
  };

  const handleSaveRating = () => {
    if (!rating || submittingRatingRef.current) return;
    submittingRatingRef.current = true;
    setIsSubmittingRating(true);
    setRatingError(null);
    const stars = rating;
    const tags = selectedTags;
    void orderRepository
      .submitRating({ orderId: order.id, stars, tags })
      .then((result) => {
        if (result.success) {
          persistRating(order.id, { stars, tags, sent: true });
          setRatingSubmitted(true);
        } else {
          // Honest failure: no success copy, the form stays so the customer
          // can retry. A 409 means the server already holds a rating.
          setRatingError(result.error.message);
        }
      })
      .catch(() => {
        setRatingError("We couldn't send your rating. Please check your connection and try again.");
      })
      .finally(() => {
        submittingRatingRef.current = false;
        setIsSubmittingRating(false);
      });
  };

  return (
    <div className="space-y-5 rounded-[var(--radius-large)] border border-divider bg-surface p-4 transition-colors sm:p-5">
      {/* Header: Order #, Store Name, Status Badge */}
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-divider pb-4">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="type-price text-base text-text-primary">#{shortCode}</span>
            <span
              className={`rounded-full border px-2.5 py-1 type-caption font-medium ${
                isCancelled || isFailed || isUnpaid
                  ? "border-error/30 bg-error/10 text-error"
                  : isTerminal
                    ? "border-success/30 bg-success/10 text-success"
                    : "border-warning/30 bg-warning/10 text-warning"
              }`}
            >
              {statusLabel}
            </span>
          </div>

          <p className="mt-2 flex flex-wrap items-center gap-1 type-caption text-text-secondary">
            <Store className="h-4 w-4 shrink-0" aria-hidden />
            <span>{order.store?.name || "Burgonomics Outlet"}</span>
            <span>•</span>
            <Clock className="h-4 w-4 shrink-0" aria-hidden />
            <span>{dateFormatted}</span>
          </p>
        </div>

        <div className="shrink-0 text-right">
          <span className="type-price whitespace-nowrap text-base text-text-primary">
            {typeof order.totals?.grandTotal === "number" &&
            Number.isFinite(order.totals.grandTotal)
              ? formatINR(order.totals.grandTotal)
              : "Total unavailable"}
          </span>
          <span className="block type-caption text-text-secondary">
            {[
              FULFILLMENT_LABELS[order.fulfillment],
              PAYMENT_METHOD_LABELS[order.payment?.method ?? ""] ?? "Payment method unavailable",
            ]
              .filter(Boolean)
              .join(" • ")}
          </span>
        </div>
      </div>

      {/* Item Summary Checklist */}
      <div className="space-y-2.5 type-caption text-text-secondary">
        {order.items?.map((item, idx) => {
          // Firestore doubles can be NaN/Infinity; Intl would paint
          // "₹NaN"/"₹∞" as if it were money. Only a finite unit price can
          // produce a line amount, and the product must be finite too, so an
          // unrenderable line price is omitted instead of fabricated.
          const lineTotal =
            typeof item.unitPrice === "number" && Number.isFinite(item.unitPrice)
              ? item.unitPrice *
                (typeof item.quantity === "number" &&
                Number.isFinite(item.quantity) &&
                item.quantity
                  ? item.quantity
                  : 1)
              : null;
          return (
            <div key={idx} className="flex items-start justify-between gap-3">
              <span className="min-w-0 flex-1 break-words">
                {item.quantity}x {item.name}
              </span>
              {lineTotal !== null && Number.isFinite(lineTotal) && (
                <span className="type-price shrink-0 whitespace-nowrap text-text-primary">
                  {formatINR(lineTotal)}
                </span>
              )}
            </div>
          );
        })}
      </div>

      {/* Post-Order 5-Star Rating Box (Completed Orders) */}
      {canRate && !ratingSubmitted && (
        <div className="p-3.5 rounded-2xl bg-bg-secondary border border-divider space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 type-body font-medium text-text-primary">
              <Sparkles className="h-4 w-4 text-accent-text" aria-hidden />
              <span>How was your meal?</span>
            </span>
            <div className="flex flex-wrap items-center gap-1">
              {[1, 2, 3, 4, 5].map((star) => (
                <button
                  key={star}
                  type="button"
                  aria-label={`Rate ${star} out of 5`}
                  aria-pressed={rating === star}
                  onClick={() => handleRate(star)}
                  className="flex h-11 w-11 cursor-pointer items-center justify-center rounded-full text-text-secondary transition-colors hover:text-accent-text"
                >
                  <Star
                    aria-hidden
                    className={`h-5 w-5 ${
                      rating && rating >= star ? "text-accent-text fill-current" : ""
                    }`}
                  />
                </button>
              ))}
            </div>
          </div>

          {rating && (
            <div className="space-y-3 border-t border-divider pt-3 animate-in fade-in duration-200">
              <div className="flex flex-wrap gap-1.5">
                {RATING_TAGS.map((tag) => (
                  <button
                    key={tag}
                    type="button"
                    aria-pressed={selectedTags.includes(tag)}
                    onClick={() => handleToggleTag(tag)}
                    className={`min-h-11 cursor-pointer rounded-full border px-3 type-caption font-medium transition-colors ${
                      selectedTags.includes(tag)
                        ? "border-primary bg-primary text-primary-foreground"
                        : "bg-bg-secondary border-divider text-text-secondary hover:text-text"
                    }`}
                  >
                    {tag}
                  </button>
                ))}
              </div>

              <button
                type="button"
                onClick={handleSaveRating}
                disabled={isSubmittingRating}
                className="min-h-11 w-full cursor-pointer rounded-full bg-primary px-4 py-2 type-button-sm text-primary-foreground transition-colors hover:bg-primary-hover disabled:cursor-wait disabled:opacity-50"
              >
                Submit Review
              </button>

              {ratingError && (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-[var(--radius-medium)] border border-error/30 bg-error/10 p-3 type-caption text-error"
                >
                  <span>{ratingError}</span>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {ratingSubmitted && (
        <div className="flex items-start gap-2 rounded-[var(--radius-medium)] border border-success/30 bg-success/10 p-3 type-caption text-success">
          <CheckCircle2 className="w-4 h-4" />
          <span>Thanks — your rating was sent to the store.</span>
        </div>
      )}

      {/* Action Buttons: 1-Tap Reorder, Track, Invoice */}
      <div className="flex flex-wrap items-center gap-3 border-t border-divider pt-4">
        {!isTerminal ? (
          <button
            type="button"
            onClick={() => void navigate({ to: `/orders/${order.id}/track` as any })}
            className="flex min-h-11 flex-1 cursor-pointer items-center justify-center gap-2 rounded-full bg-primary px-4 py-2.5 type-button-sm text-primary-foreground transition-colors hover:bg-primary-hover active:scale-[0.98]"
          >
            <Navigation className="w-3.5 h-3.5 shrink-0" />
            {/* A courier only exists for delivery orders — never promise GPS
                on dine-in/takeaway (O-09). The track screen gates its rider
                pin the same way, on real backend GPS.
                "Track delivery" wrapped to two lines in a 92px button next to a
                single-line invoice button, so the label is short and the button
                refuses to break. */}
            <span className="whitespace-nowrap">
              {order.fulfillment === "delivery" ? "Track" : "View status"}
            </span>
          </button>
        ) : (
          <button
            type="button"
            disabled={isReordering}
            onClick={() => void reorder(order)}
            className="flex min-h-11 flex-1 cursor-pointer items-center justify-center gap-2 rounded-full bg-primary px-4 py-2.5 type-button-sm text-primary-foreground transition-colors hover:bg-primary-hover active:scale-[0.98] disabled:opacity-50"
          >
            <RotateCcw className={`w-3.5 h-3.5 ${isReordering ? "animate-spin" : ""}`} />
            <span>{isReordering ? "Adding..." : "Reorder"}</span>
          </button>
        )}

        <InvoiceDownloadButton
          order={order}
          refreshBeforePrint={(current) => orderRepository.getOrderForReceipt(current)}
        />
      </div>

      {/* Reorder review: unavailable items, price changes, outlet replacement.
          Both are review-only until the customer confirms. */}
      <ReorderDialogs
        outOfStockModal={outOfStockModal}
        pendingConfirmation={pendingConfirmation}
        busy={isReordering}
        onConfirmRemaining={() => void confirmReorderRemaining()}
        onDismissOutOfStock={dismissOutOfStockModal}
        onConfirm={() => void confirmPendingReorder()}
        onCancel={cancelPendingReorder}
      />
    </div>
  );
}

export default OrderHistoryCard;
