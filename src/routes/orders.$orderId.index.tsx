import * as React from "react";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { RotateCcw, LifeBuoy, Share2, RefreshCw } from "lucide-react";

import { ProtectedRoute } from "@/features/auth/components/ProtectedRoute";
import { useAuthStore } from "@/features/auth/state/authStore";
import { AppShell } from "@/shared/layouts/AppShell";
import { AppButton } from "@/shared/components/common/AppButton";
import { Text } from "@/shared/components/common/Text";
import { Skeleton } from "@/shared/components/feedback/Skeleton";
import { EmptyState } from "@/shared/components/feedback/EmptyState";
import { FailureState } from "@/shared/components/feedback/FailureState";
import { useHydrated } from "@/shared/hooks/useHydrated";
import { toUserMessage } from "@/core/errors/userMessages";

import {
  orderRepository,
  useOrdersStore,
  selectOrderById,
  CancelOrderDialog,
  OrderStatusBadge,
  OrderPriceSummary,
  OrderTimeline,
  FulfillmentPanel,
  InvoiceDownloadButton,
  displayOrderStatus,
  orderPaymentState,
  orderPayableAmount,
  type Order,
  type OrderTrackingSnapshot,
} from "@/features/orders";
import { ReviewItemsList } from "@/features/checkout";
import { PaymentRecoveryPanel } from "@/features/payments/components/PaymentRecoveryPanel";
import { recoveryReasonForOrderMarker } from "@/features/payments/utils/paymentRecovery";
import { useReorderItems } from "@/features/orders/hooks/useReorderItems";
import { ReorderDialogs } from "@/features/orders/components/ReorderDialogs";
import { paymentStatusLabel, resolveOrderStatus } from "@/features/orders/utils/paymentState";
import { toast } from "sonner";

export const Route = createFileRoute("/orders/$orderId/")({
  head: () => ({
    meta: [
      { title: "Order details — Burgonomics" },
      { name: "description", content: "Full breakdown of your order." },
    ],
  }),
  component: OrderDetailsPage,
});

function OrderDetailsPage() {
  const { orderId } = Route.useParams();
  const navigate = useNavigate();
  const hydrated = useHydrated();
  const uid = useAuthStore((s) => s.user?.id ?? null);

  const cached = useOrdersStore(selectOrderById(orderId));

  // Local state is stamped with the identity that produced it and read back
  // through the current one: an in-place account switch drops the previous
  // account's order, tracking snapshot, error and loading state in the same
  // render that observes it, before any effect can run. The load below then
  // repopulates everything for the new identity.
  const [scope, setScope] = React.useState<{
    uid: string | null;
    order: Order | null;
    tracking: OrderTrackingSnapshot | null;
    loading: boolean;
    refreshing: boolean;
    error: string | null;
    trackingError: string | null;
  }>(() => ({
    uid,
    order: cached,
    tracking: null,
    loading: !cached,
    refreshing: false,
    error: null,
    trackingError: null,
  }));

  const current = scope.uid === uid ? scope : null;
  const order = current?.order ?? null;
  const tracking = current?.tracking ?? null;
  const loading = current === null || current.loading;
  const refreshing = current?.refreshing ?? false;
  const loadError = current?.error ?? null;
  const trackingError = current?.trackingError ?? null;

  const loadDetails = React.useCallback(
    async (opts: { isCancelled?: () => boolean; silent?: boolean } = {}) => {
      const isCancelled = opts.isCancelled ?? (() => false);
      const silent = opts.silent === true;
      if (!hydrated) return;
      // A load for a NEW identity starts from nothing (the previous account's
      // order/timeline is gone), so an ok(null) below is not-found rather than
      // a reason to keep the old cache. Same identity keeps its cached order;
      // a silent (user-initiated) refresh also keeps the page painted instead
      // of dropping back to the skeleton.
      setScope((prev) =>
        prev.uid === uid
          ? {
              ...prev,
              loading: silent ? prev.loading : true,
              refreshing: silent,
              error: null,
            }
          : {
              uid,
              order: null,
              tracking: null,
              loading: true,
              refreshing: false,
              error: null,
              trackingError: null,
            },
      );
      try {
        // Tracking FIRST: `getTracking` refreshes the server copy into the
        // per-account order cache. Reading the order in parallel served the
        // stale cache while the timeline came from the fresh snapshot, so the
        // badge/payment/totals could disagree with the timeline below them.
        const t = await orderRepository.getTracking(orderId);
        if (isCancelled()) return;
        // Now this read serves the copy the tracking refresh just wrote.
        const o = await orderRepository.getOrder(orderId);
        if (isCancelled()) return;
        // Failure branch is typed raw-capable (OrderRepository) — log + map.
        if (!o.success) console.error("[orders] detail load failed:", o.error);
        if (!t.success) console.error("[orders] detail tracking failed:", t.error);
        setScope((prev) => {
          // A late answer for the previous identity never lands in the new one.
          if (prev.uid !== uid) return prev;
          return {
            ...prev,
            order: o.success ? (o.data ?? prev.order) : prev.order,
            tracking: t.success ? t.data : prev.tracking,
            // Honest fallback: a cached order may still render, but the
            // customer is told the live/timeline read did not land — including
            // when getTracking served a cached snapshot with `refreshFailed`.
            trackingError: t.success
              ? t.data?.refreshFailed
                ? "Live status couldn't be refreshed. Showing the last saved details."
                : null
              : toUserMessage(t),
            error: o.success ? null : toUserMessage(o),
            loading: false,
            refreshing: false,
          };
        });
      } catch (err) {
        if (isCancelled()) return;
        // Raw exception text never reaches the retry panel (P1-8).
        console.error("[orders] detail load exception:", err);
        setScope((prev) =>
          prev.uid === uid
            ? {
                ...prev,
                loading: false,
                refreshing: false,
                error: "Could not load this order.",
              }
            : prev,
        );
      }
    },
    [hydrated, orderId, uid],
  );

  React.useEffect(() => {
    let cancelled = false;
    void loadDetails({ isCancelled: () => cancelled });
    return () => {
      cancelled = true;
    };
  }, [loadDetails]);

  // Hooks MUST stay above every early return: a hook below a conditional
  // return flips the hook count between renders (skeleton → loaded →
  // not-found) and crashes with React #310 on the first data load.
  const {
    reorder: triggerReorder,
    isReordering,
    outOfStockModal,
    confirmReorderRemaining,
    dismissOutOfStockModal,
    pendingConfirmation,
    confirmPendingReorder,
    cancelPendingReorder,
  } = useReorderItems();

  // Legacy/partial server docs may carry no items array; ReviewItemsList
  // dereferences lines.map(), so normalise before it ever sees the value.
  const orderItems = order && Array.isArray(order.items) ? order.items : [];
  const hasItems = orderItems.length > 0;

  const reorder = async () => {
    if (order && hasItems && !isReordering) {
      await triggerReorder(order);
    }
  };

  // CUS-16: cancelling an unpaid order uses the existing repository cancel,
  // then reloads the server's result into this page's state.
  const [cancelling, setCancelling] = React.useState(false);
  const [cancelError, setCancelError] = React.useState<string | null>(null);
  const [confirmCancelOpen, setConfirmCancelOpen] = React.useState(false);
  const handleCancelUnpaid = async () => {
    if (!order || cancelling) return;
    setCancelling(true);
    setCancelError(null);
    try {
      const res = await orderRepository.cancelOrder(order.id);
      if (res.success && res.data) {
        const cancelledOrder = res.data;
        // Adopt the server's cancelled doc only while the same identity that
        // issued the cancel is still signed in.
        setScope((prev) =>
          prev.uid === uid ? { ...prev, order: cancelledOrder, loading: false } : prev,
        );
        toast.success("Order cancelled.");
      } else {
        // `res.success && res.data` leaves ApiSuccess<null> in the else branch,
        // so the server's own refusal is read behind an explicit !success
        // check and surfaced verbatim — never replaced with generic copy that
        // would hide WHY (e.g. a rider already assigned) from the customer.
        const message = !res.success
          ? res.error.message
          : "We couldn't cancel this order. Please try again.";
        setCancelError(message);
        toast.error(message);
        // A 409 refusal means the server's view of the order is ahead of ours
        // (rider assigned, booking in flight, or already closed): reconcile
        // the badge and cancel CTA in the background without blanking the page.
        void loadDetails({ silent: true });
      }
    } catch (err) {
      // A thrown transport error must not strand the button in its busy
      // (disabled, "Cancelling…") state — report the honest failure and let
      // the customer retry.
      console.error("[orders] cancel failed:", err);
      const message = "We couldn't cancel this order. Please try again.";
      setCancelError(message);
      toast.error(message);
      void loadDetails({ silent: true });
    } finally {
      setCancelling(false);
    }
  };

  if (!hydrated || loading) return <DetailsSkeleton />;

  // A backend/network failure loading the order is NOT "not found" — it
  // must surface a retry UI so the user can recover without leaving.
  if ((loadError || trackingError) && !order) {
    return (
      <ProtectedRoute>
        <AppShell title="Order details" backTo="/orders" showTabs={false} showTopBar>
          <FailureState
            title="Couldn't load this order"
            message={loadError ?? trackingError!}
            onRetry={() => void loadDetails()}
          />
        </AppShell>
      </ProtectedRoute>
    );
  }

  // Only a confirmed empty result (order genuinely does not exist) is a
  // real "not found" — never a network/backend failure.
  if (!order) {
    return (
      <ProtectedRoute>
        <AppShell title="Order details" backTo="/orders" showTabs={false} showTopBar>
          <EmptyState
            title="Order not found"
            description="We couldn't locate this order."
            actionLabel="View all orders"
            onAction={() => navigate({ to: "/orders" })}
          />
        </AppShell>
      </ProtectedRoute>
    );
  }

  const paymentState = orderPaymentState(order);
  // A zero-payable order has nothing to complete: the payment gateway refuses
  // amount <= 0, so the "Complete payment" CTA would be a dead end. Treat it as
  // no-payment-due (the payment line already says so) and keep only cancel.
  const payableAmount = orderPayableAmount(order);
  const zeroPayable = payableAmount === 0;
  // Legacy/malformed docs can carry no status: normalize once so the badge
  // and the timeline read a real meta instead of throwing on `status.kind`.
  const orderStatus = resolveOrderStatus(order);
  // F2 — legacy/server docs can carry no payment block at all. Read through a
  // defaulted local instead of dereferencing `order.payment` directly; the
  // service also normalizes, but this keeps a hand-built/cached order safe.
  const payment = order.payment ?? { method: "unknown", label: "Payment", status: "pending" };
  // The parked-payment recovery panel is the ONE payment surface for a
  // reconciliation-marked order. The marker means money was captured but
  // could not be applied, so the unpaid/confirming sections (and their
  // "Complete payment" CTA) must not render alongside it.
  const hasReconciliationMarker = order.reconciliation?.state === "payment_review";
  // `placedAt` is required by the Order type but a hydrated legacy doc can
  // omit it (orderFromFirestore drops an unparsable value), so format once
  // and only render the separator when there is a real date to show.
  const placedAtLabel = formatDateTime(order.placedAt);

  const share = async () => {
    const res = await orderRepository.buildShareMessage(order.id);
    if (!res.success) {
      toast.error("Could not build the share link. Please try again.");
      return;
    }
    // A real track URL — the old code shared title/text with no URL, and on
    // desktop (no Web Share API) silently did nothing at all.
    const url = orderRepository.buildTrackUrl(order.id);
    const nav = navigator as Navigator & {
      share?: (data: ShareData) => Promise<void>;
      clipboard?: Clipboard;
    };
    if (typeof nav.share === "function") {
      try {
        await nav.share({ title: res.data.title, text: res.data.text, url });
      } catch {
        /* user cancelled */
      }
      return;
    }
    if (!nav.clipboard) {
      toast.error("Sharing is not available in this browser.");
      return;
    }
    try {
      await nav.clipboard.writeText(url);
      toast.success("Order tracking link copied to clipboard!");
    } catch {
      toast.error("Copy failed — long-press the address bar to copy the link.");
    }
  };

  return (
    <ProtectedRoute>
      <AppShell
        title="Order details"
        backTo="/orders"
        showTabs={false}
        showTopBar
        rightSlot={
          <button
            type="button"
            aria-label="Refresh order details"
            onClick={() => void loadDetails({ silent: true })}
            disabled={refreshing}
            className="flex h-11 w-11 cursor-pointer items-center justify-center rounded-full text-text-primary hover:bg-bg-secondary disabled:opacity-50"
          >
            <RefreshCw className={`h-4.5 w-4.5 ${refreshing ? "animate-spin" : ""}`} aria-hidden />
          </button>
        }
      >
        <div className="mx-auto max-w-[560px] space-y-4 px-4 py-4">
          {/* A cached order can still render when a read failed. Silence would
              make the stale copy look live: say what failed, and retry. */}
          {(loadError || trackingError) && (
            <div
              role="status"
              data-testid="order-refresh-notice"
              className="flex items-center justify-between gap-3 rounded-[var(--radius-large)] border border-divider bg-bg-secondary p-3.5 text-sm font-medium text-text-secondary"
            >
              <span>
                {loadError ??
                  trackingError ??
                  "Live status couldn't be refreshed. Showing the last saved details."}
              </span>
              <button
                type="button"
                onClick={() => void loadDetails({ silent: true })}
                className="min-h-11 shrink-0 font-semibold text-primary-text underline-offset-2 hover:underline"
              >
                Retry
              </button>
            </div>
          )}

          {/* Header */}
          <section className="rounded-[var(--radius-large)] border border-divider bg-surface p-4">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <Text variant="caption" tone="secondary" className="tabular-nums">
                  {order.shortCode}
                  {placedAtLabel ? ` · ${placedAtLabel}` : ""}
                </Text>
                <Text variant="titleLarge" className="mt-0.5 truncate">
                  {order.store ? order.store.name : "Restaurant details unavailable"}
                </Text>
                {order.store && (
                  <Text variant="caption" tone="secondary" className="truncate">
                    {order.store.address}
                  </Text>
                )}
              </div>
              {/* CUS-16: status is derived from the server payment state, so
                  an unpaid online order never reads as confirmed. */}
              <OrderStatusBadge status={displayOrderStatus(order) ?? orderStatus} />
            </div>
          </section>

          {/* Money we could not apply to this order (server-written marker, A08
              B5). The payer's app was usually closed when the gateway charged
              them, so the checkout-time recovery panel never got to render —
              this is the only surface that still tells them not to pay again,
              with the payment reference support needs. Read-only: the client
              never writes this field. */}
          {hasReconciliationMarker && (
            <PaymentRecoveryPanel
              reason={recoveryReasonForOrderMarker(order.reconciliation?.reason)}
              paymentId={order.reconciliation?.razorpayPaymentId ?? null}
              orderId={order.id}
              onContactSupport={() =>
                void navigate({
                  to: "/support",
                  search: {
                    topic: "payment",
                    paymentId: order.reconciliation?.razorpayPaymentId ?? undefined,
                  },
                })
              }
              onCheckOrders={() => void navigate({ to: "/orders" })}
            />
          )}

          {/* CUS-16: an unpaid online order has no kitchen progress to show.
              Offer the same two real paths as tracking. A zero-payable order
              (fully discounted) has nothing to pay: the gateway refuses
              amount <= 0, so the notice and pay CTA are hidden and only the
              cancel path remains (W19-R1 F06). */}
          {paymentState === "unpaid" && !hasReconciliationMarker && (
            <section
              data-testid={zeroPayable ? "zero-payable-order-notice" : "unpaid-order-notice"}
              className="space-y-3 rounded-[var(--radius-large)] border border-warning/40 bg-warning/10 p-4"
            >
              <div>
                <Text variant="titleLarge">
                  {zeroPayable ? "No payment due" : "Payment not completed"}
                </Text>
                <Text variant="bodyMedium" tone="secondary">
                  {zeroPayable
                    ? "There is nothing to pay for this order. You can cancel it if you no longer need it."
                    : "This order has not been paid, so the kitchen has not received it. Complete the payment to send it, or cancel the order."}
                </Text>
              </div>
              <div className="grid gap-2.5 sm:grid-cols-2">
                {!zeroPayable && (
                  <AppButton
                    variant="cta"
                    onClick={() => void navigate({ to: "/payment", search: { orderId: order.id } })}
                  >
                    Complete payment
                  </AppButton>
                )}
                <AppButton
                  variant="secondary"
                  disabled={cancelling}
                  onClick={() => setConfirmCancelOpen(true)}
                >
                  {cancelling ? "Cancelling…" : "Cancel order"}
                </AppButton>
              </div>
              {cancelError ? (
                <p
                  data-testid="cancel-error"
                  role="alert"
                  className="text-sm leading-relaxed text-error"
                >
                  {cancelError}
                </p>
              ) : null}
            </section>
          )}
          {paymentState === "confirming" && !hasReconciliationMarker && (
            <section
              data-testid="confirming-payment-notice"
              className="space-y-3 rounded-[var(--radius-large)] border border-warning/40 bg-warning/10 p-4"
            >
              <div>
                <Text variant="titleLarge">Confirming payment</Text>
                <Text variant="bodyMedium" tone="secondary">
                  We&rsquo;re confirming your payment. Please don&rsquo;t pay again &mdash; the
                  kitchen starts only after payment is confirmed.
                </Text>
              </div>
            </section>
          )}
          <CancelOrderDialog
            open={confirmCancelOpen}
            onOpenChange={setConfirmCancelOpen}
            onConfirm={() => void handleCancelUnpaid()}
          />

          {/* Timeline — an unpaid/confirming order never reached the kitchen,
              so a kitchen timeline must not render for it. */}
          {paymentState !== "unpaid" &&
            paymentState !== "confirming" &&
            tracking &&
            tracking.steps.length > 0 && (
              <section className="rounded-[var(--radius-large)] border border-divider bg-surface p-4">
                <Text variant="titleLarge" className="mb-4">
                  Timeline
                </Text>
                <OrderTimeline
                  steps={tracking.steps}
                  cancelled={orderStatus.kind === "cancelled" || orderStatus.kind === "failed"}
                />
              </section>
            )}

          {/* Fulfillment */}
          <section className="rounded-[var(--radius-large)] border border-divider bg-surface p-4">
            <FulfillmentPanel order={order} etaMinutes={tracking?.etaMinutes} />
          </section>

          {/* Items */}
          <section className="rounded-[var(--radius-large)] border border-divider bg-surface p-4">
            <Text variant="titleLarge" className="mb-3">
              Items
            </Text>
            {hasItems ? (
              <ReviewItemsList lines={orderItems} />
            ) : (
              <Text variant="bodyMedium" tone="secondary">
                No item details are available for this order.
              </Text>
            )}
            {order.notes && (
              <div className="mt-3 rounded-[var(--radius-medium)] bg-bg-secondary p-3">
                <Text variant="caption" tone="secondary">
                  Special instructions
                </Text>
                <Text variant="bodyMedium">{order.notes}</Text>
              </div>
            )}
          </section>

          {/* Price */}
          <section className="rounded-[var(--radius-large)] border border-divider bg-surface p-4">
            <Text variant="titleLarge" className="mb-3">
              Price
            </Text>
            {/* Legacy/server docs can omit totals entirely; the summary
                dereferences it, so guard exactly like the confirmation route. */}
            {order.totals && typeof order.totals === "object" ? (
              <OrderPriceSummary totals={order.totals} promo={order.promo} />
            ) : (
              <Text variant="bodyMedium" tone="secondary">
                The bill breakdown isn&apos;t available for this order. Please check your order
                details or contact support.
              </Text>
            )}
          </section>

          {/* Payment */}
          <section className="rounded-[var(--radius-large)] border border-divider bg-surface p-4">
            <Text variant="titleLarge" className="mb-1">
              Payment
            </Text>
            <Text variant="bodyMedium" tone="secondary">
              {payment.label} ·{" "}
              {hasReconciliationMarker ? "Payment under review" : paymentStatusLabel(order)}
            </Text>
            {payment.transactionId && (
              <Text variant="caption" tone="secondary" className="mt-0.5 block">
                Txn: {payment.transactionId}
              </Text>
            )}
          </section>

          {/* Actions */}
          <div className="grid grid-cols-2 gap-3">
            <AppButton
              variant="primary"
              iconLeft={<RotateCcw className="h-4 w-4" aria-hidden />}
              disabled={!hasItems}
              loading={isReordering}
              loadingLabel="Reordering…"
              onClick={() => void reorder()}
            >
              Reorder
            </AppButton>
            <AppButton
              variant="outlined"
              iconLeft={<LifeBuoy className="h-4 w-4" aria-hidden />}
              onClick={() => navigate({ to: "/support", search: { orderId: order.id } })}
            >
              Support
            </AppButton>
            <AppButton
              variant="outlined"
              iconLeft={<Share2 className="h-4 w-4" aria-hidden />}
              onClick={() => void share()}
            >
              Share
            </AppButton>
            {/* Real client-side GST invoice (same generator as order history) —
                the old tile was permanently disabled with a hover-only title. */}
            <InvoiceDownloadButton
              order={order}
              className="w-full justify-center py-3"
              refreshBeforePrint={(current) => orderRepository.getOrderForReceipt(current)}
            />
          </div>
        </div>

        <ReorderDialogs
          outOfStockModal={outOfStockModal}
          pendingConfirmation={pendingConfirmation}
          busy={isReordering}
          onConfirmRemaining={() => void confirmReorderRemaining()}
          onDismissOutOfStock={dismissOutOfStockModal}
          onConfirm={() => void confirmPendingReorder()}
          onCancel={cancelPendingReorder}
        />
      </AppShell>
    </ProtectedRoute>
  );
}

function formatDateTime(iso?: string | null): string {
  // Fail closed on a missing/unparsable timestamp: an invalid Date does not
  // throw on toLocaleString, it renders the literal "Invalid Date".
  if (!iso || Number.isNaN(Date.parse(iso))) return "";
  try {
    return new Date(iso).toLocaleString([], {
      day: "numeric",
      month: "short",
      hour: "numeric",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

function DetailsSkeleton() {
  return (
    <AppShell title="Order details" backTo="/orders" showTabs={false} showTopBar>
      <div className="mx-auto max-w-[560px] space-y-3 px-4 py-4">
        <Skeleton className="h-20 w-full" />
        <Skeleton className="h-48 w-full" />
        <Skeleton className="h-40 w-full" />
        <Skeleton className="h-32 w-full" />
      </div>
    </AppShell>
  );
}
