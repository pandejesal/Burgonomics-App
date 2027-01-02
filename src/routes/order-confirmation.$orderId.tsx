import * as React from "react";
import { createFileRoute, useNavigate, Link } from "@tanstack/react-router";
import {
  CheckCircle2,
  Clock,
  MapPin,
  ShoppingBag,
  Route as RouteIcon,
  Share2,
  FileText,
  Home,
  Bell,
  MessageSquare,
  Sparkles,
  HelpCircle,
} from "lucide-react";

import { ProtectedRoute } from "@/features/auth/components/ProtectedRoute";
import { useAuthStore } from "@/features/auth/state/authStore";
import { AppShell } from "@/shared/layouts/AppShell";
import { AppButton } from "@/shared/components/common/AppButton";
import { Text } from "@/shared/components/common/Text";
import { Skeleton } from "@/shared/components/feedback/Skeleton";
import { EmptyState } from "@/shared/components/feedback/EmptyState";
import { FailureState } from "@/shared/components/feedback/FailureState";
import { toUserMessage } from "@/core/errors/userMessages";
import { toast } from "@/shared/components/feedback/AppToaster";
import { useHydrated } from "@/shared/hooks/useHydrated";
import { HapticService } from "@/core/services/haptics";
import {
  orderRepository,
  useOrdersStore,
  selectOrderById,
  orderPaymentState,
  CancelOrderDialog,
  OrderStatusBadge,
  OrderPriceSummary,
  OrderSuccessCelebration,
  EstimatedDeliveryCountdown,
  type Order,
  type OrderStatusMeta,
} from "@/features/orders";
import { ReviewItemsList } from "@/features/checkout";
import { paymentStatusLabel, resolveOrderStatus } from "@/features/orders/utils/paymentState";
import { orderPayableAmount } from "@/features/orders/models";
import { PushOptInCard } from "@/features/notifications/components/PushOptInCard";
import {
  readPushPromptDecision,
  shouldOfferPushPrompt,
  type PushPromptDecision,
} from "@/features/notifications/pushPrompt";
import {
  getPushStatusSnapshot,
  requestPushPermissionsWithListeners,
} from "@/shared/platform/pushNotifications";
import { getPlatform } from "@/shared/platform/platform";
import { db } from "@/core/config/firebase";
import { doc, onSnapshot } from "firebase/firestore";

export const Route = createFileRoute("/order-confirmation/$orderId")({
  head: () => ({
    meta: [
      { title: "Order Confirmed — Burgonomics (100% Pure Veg)" },
      {
        name: "description",
        content: "Your 100% Pure Veg order is being prepared.",
      },
    ],
  }),
  component: OrderConfirmationPage,
});

/**
 * Merge a live snapshot status onto the cached one. Spreading the raw values
 * used to explode a flat-string status into character-index keys (and lose the
 * update entirely); resolving both through the status catalog keeps a complete
 * meta, and a code-only object keeps the catalog kind/terminal.
 */
function mergeStatusMeta(cached: unknown, live: unknown): OrderStatusMeta {
  return {
    ...resolveOrderStatus({ status: cached } as Order),
    ...resolveOrderStatus({ status: live } as Order),
  };
}

/**
 * Paid truth the server writes OUTSIDE the nested payment block: webhooks set
 * top-level `paymentStatus` / `capturedAmountPaise` and dotted
 * `payment.status` / `payment.capturedAmountPaise` (see orderPaymentState).
 * The live listener used to merge only the nested block, so the receipt stayed
 * in the unpaid branch while the document said captured (W19-R1 F01).
 */
const LIVE_PAID_TRUTH_KEYS = [
  "paymentStatus",
  "capturedAmountPaise",
  "payment.status",
  "payment.capturedAmountPaise",
] as const;

/**
 * Merge one live snapshot onto the cached order. Status resolves through the
 * catalog (see mergeStatusMeta) and the nested payment block is merged, never
 * replaced; server paid-truth fields are forwarded exactly as the document
 * holds them.
 */
function mergeLiveOrder(cached: Order, liveData: Record<string, unknown>): Order {
  const merged: Order & Record<string, unknown> = {
    ...cached,
    status: liveData.status ? mergeStatusMeta(cached.status, liveData.status) : cached.status,
    payment: liveData.payment
      ? { ...cached.payment, ...(liveData.payment as Order["payment"]) }
      : cached.payment,
    petpoojaStatus:
      liveData.petpoojaStatus !== undefined
        ? (liveData.petpoojaStatus as Order["petpoojaStatus"])
        : cached.petpoojaStatus,
    whatsappOptIn:
      typeof liveData.whatsappOptIn === "boolean" ? liveData.whatsappOptIn : cached.whatsappOptIn,
  };
  for (const key of LIVE_PAID_TRUTH_KEYS) {
    if (liveData[key] !== undefined) merged[key] = liveData[key];
  }
  return merged;
}

function OrderConfirmationPage() {
  // Same guard as the sibling order routes (orders/$orderId, .../track): the
  // screen only mounts once the session is bootstrapped and authenticated.
  // The split matters here because this page seeds from the persisted orders
  // cache and opens an orders/{orderId} listener, writes WhatsApp consent and
  // can cancel an order — none of that may run for a signed-out device. On a
  // later session expiry the guard unmounts the content and its effect
  // cleanup closes the listener.
  return (
    <ProtectedRoute>
      <OrderConfirmationContent />
    </ProtectedRoute>
  );
}

function OrderConfirmationContent() {
  const { orderId } = Route.useParams();
  const navigate = useNavigate();
  const hydrated = useHydrated();
  const uid = useAuthStore((s) => s.user?.id ?? null);
  const cachedOrder = useOrdersStore(selectOrderById(orderId));

  // Local state is stamped with the identity that produced it and read back
  // through the current one: an in-place account switch drops the previous
  // account's receipt, error, loading flag and WhatsApp consent in the same
  // render that observes it, before any effect can run. The subscription
  // below then repopulates everything for the new identity.
  const [scope, setScope] = React.useState<{
    uid: string | null;
    order: Order | null;
    loading: boolean;
    error: string | null;
    whatsappOptIn: boolean;
  }>(() => ({
    uid,
    order: cachedOrder,
    loading: !cachedOrder,
    error: null,
    // Legacy order documents have no whatsappOptIn field — render those as
    // off (never assert consent the document does not store); new orders are
    // stamped with a boolean at creation.
    whatsappOptIn: cachedOrder?.whatsappOptIn === true,
  }));

  const current = scope.uid === uid ? scope : null;
  const order = current?.order ?? null;
  const loading = current === null || current.loading;
  const loadError = current?.error ?? null;
  const whatsappOptIn = current?.whatsappOptIn ?? false;

  const [reloadToken, setReloadToken] = React.useState(0);
  const [liveSyncError, setLiveSyncError] = React.useState(false);
  const [waBusy, setWaBusy] = React.useState(false);
  const [cancellingUnpaid, setCancellingUnpaid] = React.useState(false);
  const [confirmCancelOpen, setConfirmCancelOpen] = React.useState(false);
  // One-time push opt-in. Decision is persisted device-locally (see
  // features/notifications/pushPrompt.ts); this state only drives the render.
  const [pushDecision, setPushDecision] = React.useState<PushPromptDecision | null>(null);
  const cancelUnpaid = async () => {
    if (!order) return;
    setCancellingUnpaid(true);
    try {
      const res = await orderRepository.cancelOrder(order.id);
      if (res.success && res.data) {
        const cancelledOrder = res.data;
        // Adopt the server's cancelled doc only while the identity that
        // issued the cancel is still signed in.
        setScope((prev) =>
          prev.uid === uid ? { ...prev, order: cancelledOrder, loading: false } : prev,
        );
        toast.success("Order cancelled.");
      } else {
        toast.error("We couldn't cancel this order. Please try again.");
      }
    } catch {
      // A thrown transport error must not strand the button in its busy
      // (disabled) state — surface the same honest failure instead.
      toast.error("We couldn't cancel this order. Please try again.");
    } finally {
      setCancellingUnpaid(false);
    }
  };
  // Sync the toggle once the order document arrives (cache-miss deep
  // links): it must reflect the stored opt-in, never a hardcoded default.
  React.useEffect(() => {
    if (typeof order?.whatsappOptIn !== "boolean") return;
    const stored = order.whatsappOptIn;
    setScope((prev) =>
      prev.uid === uid && prev.whatsappOptIn !== stored ? { ...prev, whatsappOptIn: stored } : prev,
    );
  }, [uid, order?.id, order?.whatsappOptIn]);

  // Loyalty is retired (owner decision 2026-11-20: "Loyalty no: hide coins,
  // tiers and points everywhere"). The "wallet credit" celebration and the
  // 5%-per-order phantom points were already removed; this effect pulled the
  // remaining server balance so that celebration could render. With no earn
  // path and no wallet screen, there is nothing left to sync, and the effect
  // only produced a background read on a retired feature.

  // The confirmation screen is a READ-ONLY receipt. Completion (cart clear,
  // payment reset, success haptic) belongs to the flow that actually finished
  // the order (checkout/payment success handlers). Re-running it here destroyed
  // a NEWER in-progress order's checkout form and pending reconciliation just
  // because an old receipt was opened from order history.

  // Real-time Firestore snapshot subscription with fallback to repository
  React.useEffect(() => {
    if (!hydrated) return;

    let unsub: (() => void) | null = null;
    let cancelled = false;

    // A load for a NEW identity starts from nothing: the cached receipt
    // belongs to the account that just left, so an ok(null) below must read as
    // not-found instead of preserving it. Same identity keeps its cache.
    setScope((prev) =>
      prev.uid === uid
        ? { ...prev, error: null }
        : { uid, order: null, loading: true, error: null, whatsappOptIn: false },
    );

    // 1. Initial fetch via repository — .catch guarantees no stuck skeleton
    // on transport throw (B4-S2-resume leftover).
    void orderRepository
      .getOrder(orderId)
      .then((res) => {
        if (cancelled) return;
        setScope((prev) => {
          // A late answer for the previous identity never lands in the new one.
          if (prev.uid !== uid) return prev;
          if (res.success) {
            // Preserve the cached order on ok(null) for the SAME identity: a
            // backend miss/denial must not masquerade as "not found" nor wipe
            // the just-placed order. After a switch there is nothing to keep.
            return res.data ? { ...prev, order: res.data, error: null } : { ...prev, error: null };
          }
          // A failed read is not an absent order: surface a retry instead
          // of the "Order Not Found" empty state below.
          return { ...prev, error: toUserMessage(res) };
        });
      })
      .catch(() => {
        if (!cancelled)
          setScope((prev) =>
            prev.uid === uid
              ? { ...prev, error: "We couldn't load this order. Please try again." }
              : prev,
          );
      })
      .finally(() => {
        if (!cancelled) setScope((prev) => (prev.uid === uid ? { ...prev, loading: false } : prev));
      });

    // 2. Real-time Firestore document listener if db is initialized
    setLiveSyncError(false);
    try {
      if (db) {
        const orderDocRef = doc(db, "orders", orderId);
        unsub = onSnapshot(
          orderDocRef,
          (docSnap) => {
            if (!cancelled) setLiveSyncError(false);
            if (docSnap.exists() && !cancelled) {
              const liveData = docSnap.data();
              setScope((prev) => {
                if (prev.uid !== uid || !prev.order) return prev;
                return { ...prev, order: mergeLiveOrder(prev.order, liveData) };
              });
            }
          },
          (err) => {
            console.warn("[Firestore onSnapshot] Order listener fell back to cached data:", err);
            if (!cancelled) setLiveSyncError(true);
          },
        );
      }
    } catch {
      if (!cancelled) setLiveSyncError(true);
    }

    return () => {
      cancelled = true;
      if (unsub) unsub();
    };
  }, [hydrated, orderId, reloadToken, uid]);

  // One-time push opt-in: read the recorded answer once hydrated. This effect
  // NEVER prompts and never blocks the receipt — it only decides whether the
  // card may render. Reading it after `hydrated` avoids a persisted-state
  // hydration mismatch.
  React.useEffect(() => {
    if (!hydrated) return;
    setPushDecision(readPushPromptDecision());
  }, [hydrated]);

  if (!hydrated || loading) return <ConfirmationSkeleton />;

  // A failed read must never read as "Order not found" (only a confirmed
  // empty result may). With no cached order to show, offer a retry.
  if (!order && loadError) {
    return (
      <AppShell title="Order" showTabs={false} showTopBar>
        <FailureState
          title="Couldn't load this order"
          message={loadError}
          onRetry={() => {
            setScope((prev) =>
              prev.uid === uid
                ? { ...prev, loading: true, error: null }
                : { uid, order: null, loading: true, error: null, whatsappOptIn: false },
            );
            setReloadToken((value) => value + 1);
          }}
        />
      </AppShell>
    );
  }

  if (!order) {
    return (
      <AppShell title="Order Confirmed" showTabs={false} showTopBar>
        <EmptyState
          title="Order Not Found"
          description="We couldn't locate this order. It may have been archived or removed."
          actionLabel="Back to Home"
          onAction={() => navigate({ to: "/home" })}
        />
      </AppShell>
    );
  }

  // Legacy/partial documents can omit the collection fields this receipt
  // renders (items, payment, totals, shortCode). Derive safe locals once:
  // every branch below reads these instead of the raw order.
  const items = Array.isArray(order.items) ? order.items : [];
  const payment = {
    method: order.payment?.method ?? ("unknown" as const),
    label: order.payment?.label || "Payment",
    status: order.payment?.status ?? ("pending" as const),
  };
  const shortCode = order.shortCode || order.id?.slice(-6).toUpperCase() || "Order";

  // Legacy/malformed docs can carry no status: the countdown and badge below
  // must receive a real meta, never a raw `order.status` that throws on
  // `.terminal` / `.kind`.
  const orderStatus = resolveOrderStatus(order);

  // A cancelled/failed/refunded order reopened here must not get the success
  // celebration, countdown or tracking CTA below. Read the NORMALIZED meta,
  // not the raw wire shape: a legacy flat-string status has no `.kind`, so
  // "REFUNDED" used to fall through to the placed celebration.
  const normalizedCode = String(orderStatus.code ?? "")
    .trim()
    .toUpperCase();
  const isCancelled =
    orderStatus.kind === "cancelled" ||
    normalizedCode === "CANCELLED" ||
    normalizedCode === "CANCELED" ||
    normalizedCode === "REFUNDED";
  const isFailedOrder = orderStatus.kind === "failed" || normalizedCode === "FAILED";
  if (isCancelled || isFailedOrder) {
    return (
      <AppShell
        title={isCancelled ? "Order cancelled" : "Order failed"}
        showTabs={false}
        showTopBar={false}
      >
        <div className="mx-auto max-w-[560px] space-y-5 px-4 pb-12 pt-8 sm:px-6">
          <section className="space-y-4 rounded-2xl border border-divider bg-surface p-5 shadow-xs">
            <h1 className="text-xl font-semibold text-text">
              {isCancelled ? "Order cancelled" : "Order failed"}
            </h1>
            <p className="text-sm leading-relaxed text-text-secondary">
              Order {shortCode} —{" "}
              {isCancelled
                ? "this order was cancelled and will not be prepared. If you paid online, any refund is handled by the store and your bank; please contact support if it does not arrive."
                : "this order could not be completed and will not be prepared. Please contact support if you were charged."}
            </p>
            <button
              type="button"
              onClick={() => void navigate({ to: "/orders" })}
              className="min-h-11 text-sm font-semibold text-primary-text underline-offset-2 hover:underline"
            >
              View all orders
            </button>
          </section>
        </div>
      </AppShell>
    );
  }

  // CUS-16: this screen may be reopened/deep-linked for an online order whose
  // payment never completed. "Order Confirmed" would be false, so show the
  // payment truth and the two real paths (pay, or cancel via the repository).
  const paymentState = orderPaymentState(order);
  // A zero-payable order (fully discounted / free) has nothing to complete:
  // the gateway refuses amount <= 0, so the "Complete payment" CTA would be a
  // dead end that ends up marking the order payment-failed. Mirror the order
  // details screen: no-payment-due copy and only the cancel path (W20-R1 F01).
  const zeroPayable = orderPayableAmount(order) === 0;
  if (paymentState === "unpaid" || paymentState === "confirming") {
    const unpaidTitle = zeroPayable ? "No payment due" : "Payment not completed";
    return (
      <AppShell
        title={paymentState === "unpaid" ? unpaidTitle : "Confirming payment"}
        showTabs={false}
        showTopBar={false}
      >
        <div className="mx-auto max-w-[560px] space-y-5 px-4 pb-12 pt-8 sm:px-6">
          <section className="space-y-4 rounded-2xl border border-warning/40 bg-warning/10 p-5 shadow-xs">
            <h1 className="text-xl font-semibold text-text">
              {paymentState === "unpaid" ? unpaidTitle : "Confirming payment"}
            </h1>
            <p className="text-sm leading-relaxed text-text-secondary">
              Order {shortCode} —{" "}
              {paymentState === "unpaid"
                ? zeroPayable
                  ? "there is nothing to pay for this order. You can cancel it if you no longer need it."
                  : "this order has not been paid, so the kitchen has not received it. Complete the payment to send it, or cancel the order."
                : "we're confirming your payment with the bank. This usually takes a few seconds — please don't pay again."}
            </p>
            {paymentState === "unpaid" && (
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
                  disabled={cancellingUnpaid}
                  onClick={() => setConfirmCancelOpen(true)}
                >
                  {cancellingUnpaid ? "Cancelling…" : "Cancel order"}
                </AppButton>
              </div>
            )}
            <CancelOrderDialog
              open={confirmCancelOpen}
              onOpenChange={setConfirmCancelOpen}
              onConfirm={() => void cancelUnpaid()}
            />
            <button
              type="button"
              onClick={() => void navigate({ to: "/orders" })}
              className="min-h-11 text-sm font-semibold text-primary-text underline-offset-2 hover:underline"
            >
              View all orders
            </button>
          </section>
        </div>
      </AppShell>
    );
  }

  // A delivered / picked-up / completed order reopened here must not show
  // "Order Placed Successfully! / Your order is being prepared." with confetti
  // and a live countdown. The celebration belongs to the moment an order is
  // placed; reopening the receipt later shows a read-only completion summary.
  // READY_TO_SERVE is deliberately absent: the catalog classifies it
  // in_progress / non-terminal (the dine-in recipe still has COMPLETED after
  // it), so it must keep the live receipt with its Track CTA instead of a
  // read-only "is complete" summary.
  const TERMINAL_SUCCESS_CODES = new Set(["DELIVERED", "PICKED_UP", "PICKEDUP", "COMPLETED"]);
  const isTerminalSuccess =
    orderStatus.kind === "completed" ||
    TERMINAL_SUCCESS_CODES.has(normalizedCode) ||
    orderStatus.terminal === true;
  if (isTerminalSuccess) {
    const completionLabel =
      orderStatus.code !== "UNKNOWN"
        ? orderStatus.label
        : order.fulfillment === "delivery"
          ? "Delivered"
          : "Completed";
    return (
      <AppShell title="Order summary" showTabs={false} showTopBar>
        <div className="mx-auto max-w-[560px] space-y-5 px-4 pb-12 pt-8 sm:px-6">
          <section
            aria-label="Completed order summary"
            className="space-y-4 rounded-2xl border border-divider bg-surface p-5 shadow-xs"
          >
            <div className="flex items-start gap-3">
              <CheckCircle2 className="mt-0.5 h-6 w-6 shrink-0 text-success" aria-hidden />
              <div className="min-w-0">
                <h1 className="text-xl font-semibold text-text">{completionLabel}</h1>
                <p className="text-sm leading-relaxed text-text-secondary">
                  Order {shortCode} is complete. This is your read-only receipt — the kitchen is not
                  preparing this order again.
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 border-t border-divider pt-4">
              <OrderStatusBadge status={orderStatus} />
              <span className="type-caption text-text-secondary">
                {items.length} {items.length === 1 ? "item" : "items"}
              </span>
            </div>

            <div className="grid gap-2.5 sm:grid-cols-2">
              <AppButton
                variant="cta"
                onClick={() =>
                  void navigate({ to: "/orders/$orderId", params: { orderId: order.id } })
                }
              >
                View order details
              </AppButton>
              <button
                type="button"
                onClick={() => void navigate({ to: "/orders" })}
                className="min-h-11 rounded-xl border border-divider bg-surface px-4 py-3 text-sm font-semibold text-text transition-colors hover:border-primary"
              >
                View all orders
              </button>
            </div>
          </section>
        </div>
      </AppShell>
    );
  }

  const eta = order.estimatedAt
    ? Math.max(0, Math.round((+new Date(order.estimatedAt) - Date.now()) / 60_000))
    : undefined;

  // Only beside a real, paid, confirmed order (the unpaid/confirming states
  // returned above). Native + push enabled + undecided OS state + no recorded
  // answer only.
  const pushStatus = getPushStatusSnapshot();
  const showPushPrompt = shouldOfferPushPrompt({
    platform: getPlatform(),
    permission: pushStatus.permission,
    enabled: pushStatus.enabled,
    decision: pushDecision,
    hasConfirmedOrder: true,
  });

  const fulfillmentLabel =
    order.fulfillment === "delivery"
      ? "Delivery"
      : order.fulfillment === "takeaway"
        ? "Takeaway"
        : "Dine-in";

  // Persist the opt-in to the order document — never toast before the
  // write resolves (P0-3: simulated consent). On failure the toggle keeps
  // its prior state and reports the error honestly.
  const toggleWhatsappOptIn = async () => {
    if (waBusy || !order) return;
    const next = !whatsappOptIn;
    void HapticService.selection();
    setWaBusy(true);
    try {
      const res = await orderRepository.setWhatsappOptIn(order.id, next);
      if (!res.success) {
        toast.error("Could not save your WhatsApp preference. Please try again.");
        return;
      }
      setScope((prev) =>
        prev.uid === uid && prev.order
          ? { ...prev, whatsappOptIn: next, order: { ...prev.order, whatsappOptIn: next } }
          : prev,
      );
      toast.success(next ? "WhatsApp tracking updates enabled!" : "WhatsApp updates turned off");
    } catch {
      // A thrown transport error must not strand the switch disabled or
      // assert a preference the server never stored.
      toast.error("Could not save your WhatsApp preference. Please try again.");
    } finally {
      setWaBusy(false);
    }
  };

  const shareOrder = async () => {
    const res = await orderRepository.buildShareMessage(order.id);
    if (!res.success) {
      toast.error("Could not build the share link. Please try again.");
      return;
    }
    const url = orderRepository.buildTrackUrl(order.id);
    const nav = navigator as Navigator & {
      share?: (data: ShareData) => Promise<void>;
      clipboard?: Clipboard;
    };
    if (typeof nav.share === "function") {
      try {
        await nav.share({
          title: res.data.title,
          text: res.data.text,
          url,
        });
      } catch {
        /* user dismissed share dialog */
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
    <AppShell title="Order Confirmed" showTabs={false} showTopBar={false}>
      <div className="mx-auto flex min-h-[100dvh] max-w-[560px] flex-col space-y-5 px-4 pb-12 pt-8 sm:px-6">
        {liveSyncError && (
          <div
            role="status"
            data-testid="confirmation-live-sync-notice"
            className="flex items-center justify-between gap-3 rounded-xl border border-warning/40 bg-warning/10 p-3 text-sm font-medium text-warning"
          >
            <span>Live updates paused — showing last known status.</span>
            <button
              type="button"
              onClick={() => setReloadToken((t) => t + 1)}
              className="min-h-11 shrink-0 font-semibold text-primary-text underline-offset-2 hover:underline"
            >
              Retry
            </button>
          </div>
        )}

        {/* 1. Celebratory Animation & Mascot */}
        <OrderSuccessCelebration orderNumber={shortCode} petpoojaStatus={order.petpoojaStatus} />

        {/* 2. Real-Time Makeline & Delivery Countdown */}
        <EstimatedDeliveryCountdown
          fulfillment={order.fulfillment}
          status={orderStatus}
          estimatedMinutes={eta}
          estimatedAt={order.estimatedAt}
        />

        {/* Loop 65/120: earned-card REMOVED — it celebrated phantom points
          as wallet credit with zero server backing (no purchase-earn
          program exists). QUEUED product call: server purchase-earn rule +
          honest earn UI. */}

        {/* 4. Order & Fulfillment Summary Card */}
        <section
          aria-label="Order Details"
          className="rounded-2xl border border-divider bg-surface p-4 sm:p-5 shadow-xs space-y-4"
        >
          <div className="flex items-center justify-between gap-3 border-b border-divider pb-4">
            <div>
              <span className="type-label-medium text-text-secondary">Order number</span>
              <p className="text-base font-semibold tabular-nums text-text">{shortCode}</p>
            </div>
            <OrderStatusBadge status={orderStatus} />
          </div>

          {/* Takeaway Pickup Token Banner */}
          {order.fulfillment === "takeaway" && (
            <div className="flex items-center justify-between gap-3 rounded-2xl border border-primary/25 bg-primary/10 p-4">
              <div>
                <span className="block type-label-medium text-primary-text">
                  Counter pickup token
                </span>
                <span className="text-2xl font-semibold tabular-nums text-primary-text">
                  {shortCode.split("-").pop() || shortCode}
                </span>
              </div>
              <span className="rounded-full bg-primary px-3 py-1 text-sm font-semibold text-primary-foreground shadow-xs">
                Show at counter
              </span>
            </div>
          )}

          {/* Dine-In Table Banner */}
          {order.fulfillment === "dinein" && order.tableNumber && (
            <div className="flex items-center justify-between gap-3 rounded-2xl border border-primary/25 bg-primary/10 p-4">
              <div>
                <span className="block type-label-medium text-primary-text">Dine-in table</span>
                <span className="text-2xl font-semibold tabular-nums text-primary-text">
                  Table {order.tableNumber}
                </span>
              </div>
              <span className="rounded-full bg-success/15 px-3 py-1 text-sm font-semibold text-success">
                Order sent to kitchen
              </span>
            </div>
          )}

          <div className="space-y-4 pt-1">
            <MetaRow icon={<ShoppingBag className="h-4 w-4" />} label="Fulfillment mode">
              {fulfillmentLabel}
            </MetaRow>

            <MetaRow icon={<MapPin className="h-4 w-4" />} label="Branch outlet">
              {order.store?.name ? (
                <>
                  <span className="block font-semibold text-text">{order.store.name}</span>
                  <span className="block leading-relaxed text-text-secondary">
                    {order.store.address}
                  </span>
                </>
              ) : (
                // F7: server-created cash docs can omit the display store.
                // Say so instead of throwing on `order.store.name`.
                <span className="block text-text-secondary">Outlet details unavailable</span>
              )}
            </MetaRow>

            <MetaRow icon={<FileText className="h-4 w-4" />} label="Payment status">
              <span className="font-semibold text-text">
                {payment.label} ·{" "}
                {paymentStatusLabel(order, {
                  cashPending: "Cash on Delivery (Pending)",
                  payAtStore: "Pay at Counter",
                  cash: "Cash on Delivery",
                })}
              </span>
            </MetaRow>
          </div>
        </section>

        {/* 5. Itemized Order Review */}
        <section
          aria-label="Ordered Items"
          className="space-y-4 rounded-2xl border border-divider bg-surface p-4 sm:p-5 shadow-xs"
        >
          <h3 className="type-title-large text-text">
            Your ordered items ({items.length} {items.length === 1 ? "Item" : "Items"})
          </h3>
          <ReviewItemsList lines={items} />
        </section>

        {/* 6. Bill Summary Breakdown */}
        <section
          aria-label="Bill Breakdown"
          className="space-y-4 rounded-2xl border border-divider bg-surface p-4 sm:p-5 shadow-xs"
        >
          <h3 className="type-title-large text-text">Price breakdown</h3>
          {order.totals && typeof order.totals === "object" ? (
            <OrderPriceSummary totals={order.totals} promo={order.promo} />
          ) : (
            <p className="text-sm leading-relaxed text-text-secondary">
              The bill breakdown isn&apos;t available for this order. Please check your order
              details or contact support.
            </p>
          )}
        </section>

        {/* 6b. One-time push opt-in — native only, once per install, only
            while the OS has not decided. Turn on prompts then registers (the
            token links to the signed-in user through the existing registration
            listener); Not now is remembered and never nags again. */}
        {showPushPrompt && (
          <PushOptInCard
            onRequestPermission={requestPushPermissionsWithListeners}
            onAnswered={setPushDecision}
          />
        )}

        {/* 7. WhatsApp Updates Toggle */}
        <section className="flex items-center justify-between gap-4 rounded-2xl border border-divider bg-surface p-4 shadow-xs select-none">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-success/15 text-success">
              <MessageSquare className="h-4 w-4" aria-hidden />
            </div>
            <div>
              <p className="text-sm font-semibold text-text">Send updates via WhatsApp</p>
              <p className="text-sm leading-relaxed text-text-secondary">
                Receive live order alerts on your verified mobile number
              </p>
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={whatsappOptIn}
            aria-label="Send updates via WhatsApp"
            disabled={waBusy}
            onClick={() => {
              void toggleWhatsappOptIn();
            }}
            className={`relative flex h-7 w-12 shrink-0 items-center rounded-full p-1 transition-colors cursor-pointer after:absolute after:-inset-x-1 after:-inset-y-2 after:content-[''] disabled:opacity-60 ${
              whatsappOptIn ? "bg-primary" : "bg-divider"
            }`}
          >
            <div
              className={`h-5 w-5 rounded-full bg-white transition-transform ${
                whatsappOptIn ? "translate-x-5" : "translate-x-0"
              }`}
            />
          </button>
        </section>

        {/* 8. Primary Track Order & Navigation CTAs */}
        <div className="space-y-3 pt-2">
          <button
            type="button"
            onClick={() => {
              void HapticService.impact("medium");
              void navigate({ to: "/orders/$orderId/track", params: { orderId: order.id } });
            }}
            className="flex min-h-[52px] w-full items-center justify-center gap-2 rounded-2xl bg-primary px-6 py-4 text-base font-semibold text-primary-foreground shadow-lg transition-colors hover:bg-primary-hover active:scale-[0.98] cursor-pointer"
          >
            <RouteIcon className="h-5 w-5 stroke-[2.5px]" aria-hidden />
            <span>Track your order</span>
          </button>

          <div className="grid grid-cols-2 gap-3">
            <button
              type="button"
              onClick={() => void shareOrder()}
              className="flex min-h-11 items-center justify-center gap-2 rounded-xl border border-divider bg-surface px-4 py-3 text-sm font-semibold text-text transition-colors hover:border-primary cursor-pointer"
            >
              <Share2 className="h-4 w-4" aria-hidden />
              <span>Share order</span>
            </button>

            <Link
              to="/support"
              search={{ orderId: order.id }}
              className="flex min-h-11 items-center justify-center gap-2 rounded-xl border border-divider bg-surface px-4 py-3 text-sm font-semibold text-text transition-colors hover:border-primary cursor-pointer"
            >
              <HelpCircle className="h-4 w-4" aria-hidden />
              <span>Need help?</span>
            </Link>
          </div>

          <div className="pt-2 text-center">
            <Link
              to="/home"
              className="inline-flex min-h-11 items-center gap-1.5 text-sm font-semibold text-primary-text hover:underline"
            >
              <Home className="h-4 w-4" aria-hidden />
              <span>Back to home</span>
            </Link>
          </div>
        </div>
      </div>
    </AppShell>
  );
}

function MetaRow({
  icon,
  label,
  children,
}: {
  icon: React.ReactNode;
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex items-start gap-3">
      <span className="mt-0.5 text-text-secondary">{icon}</span>
      <div className="min-w-0 flex-1">
        <span className="block type-label-medium text-text-secondary">{label}</span>
        <div className="mt-0.5 text-sm leading-relaxed text-text">{children}</div>
      </div>
    </div>
  );
}

function ConfirmationSkeleton() {
  return (
    <AppShell title="Order Confirmed" showTabs={false} showTopBar={false}>
      <div
        role="status"
        aria-busy="true"
        aria-label="Loading your order"
        className="mx-auto max-w-[560px] space-y-4 px-6 py-10"
      >
        <span className="sr-only">Loading your order…</span>
        <Skeleton className="mx-auto h-28 w-28 rounded-full" />
        <Skeleton className="mx-auto h-6 w-48 rounded-xl" />
        <Skeleton className="h-32 w-full rounded-2xl" />
        <Skeleton className="h-44 w-full rounded-2xl" />
        <Skeleton className="h-14 w-full rounded-2xl" />
      </div>
    </AppShell>
  );
}
