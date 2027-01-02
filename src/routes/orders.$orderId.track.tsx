import * as React from "react";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import {
  RefreshCw,
  Phone,
  Mail,
  Receipt,
  ChevronDown,
  ChevronUp,
  Clock,
  FileText,
} from "lucide-react";
import { toast } from "sonner";
import { ProtectedRoute } from "@/features/auth/components/ProtectedRoute";
import { useAuthStore } from "@/features/auth/state/authStore";
import { APP } from "@/core/constants/app";
import { AppShell } from "@/shared/layouts/AppShell";
import { Skeleton } from "@/shared/components/feedback/Skeleton";
import { EmptyState } from "@/shared/components/feedback/EmptyState";
import { FailureState } from "@/shared/components/feedback/FailureState";
import { toUserMessage } from "@/core/errors/userMessages";
import { useHydrated } from "@/shared/hooks/useHydrated";
import { HapticService } from "@/core/services/haptics";
import { formatINR } from "@/core/utils/format";
import { isSafeTelNumber } from "@/shared/utils/urlSafety";
import { ordersService } from "@/features/orders/services/ordersService";
import { useStorePhone } from "@/features/orders/hooks/useStorePhone";
import { DeliveryCodeCard } from "@/features/tracking/components/DeliveryCodeCard";

import {
  orderRepository,
  useOrdersStore,
  selectOrderById,
  useOrderTracking,
  CancelOrderDialog,
  type Order,
} from "@/features/orders";
import { resolveReceiptMoney } from "@/features/orders/utils/receiptMoney";
import { orderPaymentState, resolveOrderStatus } from "@/features/orders/utils/paymentState";
import { orderPayableAmount } from "@/features/orders/models";
import {
  COUNTER_UPI_CANCEL_PENDING_COPY,
  COUNTER_UPI_RETURN_PENDING_COPY,
  isPaidCounterUpiOrder,
} from "@/features/orders/utils/refundCopy";
import {
  DeliveryStepTracker,
  LiveOrderMap,
  RiderContactCard,
  usePorterLiveTracking,
} from "@/features/tracking";

export const Route = createFileRoute("/orders/$orderId/track")({
  head: () => ({
    meta: [
      { title: "Track Order — Burgonomics" },
      {
        name: "description",
        content: "Track your Burgonomics order status, stages, and estimated time.",
      },
    ],
  }),
  component: TrackOrderPage,
});

function TrackOrderPage() {
  const { orderId } = Route.useParams();
  const navigate = useNavigate();
  const hydrated = useHydrated();
  const uid = useAuthStore((s) => s.user?.id ?? null);

  const cachedOrder = useOrdersStore(selectOrderById(orderId));

  // Every piece of page-local state is stamped with the identity that
  // produced it and read back through the current one. An in-place account
  // switch on a shared device therefore drops the previous account's order,
  // error and receipt panel in the same render that observes it, before any
  // effect can run; the load effect below repopulates it for the new identity.
  const [loadState, setLoadState] = React.useState<{
    uid: string | null;
    order: Order | null;
    loading: boolean;
    error: string | null;
  }>(() => ({ uid, order: cachedOrder, loading: !cachedOrder, error: null }));
  const [receiptState, setReceiptState] = React.useState<{
    uid: string | null;
    open: boolean;
  }>(() => ({ uid, open: false }));
  const [reloadToken, setReloadToken] = React.useState(0);

  const load = loadState.uid === uid ? loadState : null;
  const loadedOrder = load?.order ?? null;
  const loadError = load?.error ?? null;
  const loadingOrder = load === null || load.loading;
  const receiptOpen = receiptState.uid === uid && receiptState.open;
  const toggleReceipt = () =>
    setReceiptState((prev) => (prev.uid === uid ? { uid, open: !prev.open } : { uid, open: true }));
  // Server-confirmed mutations (cancel) land only in the identity that is
  // still signed in; a response crossing an account switch is dropped.
  const adoptServerOrder = (next: Order) =>
    setLoadState((prev) =>
      prev.uid === uid ? { ...prev, order: next, loading: false, error: null } : prev,
    );

  const trackingHook = useOrderTracking(hydrated ? orderId : null, { uid });
  const snapshot = trackingHook.snapshot?.orderId === orderId ? trackingHook.snapshot : null;
  // Derive during render, not a later effect: a live terminal/refund/consumed
  // signal must hide a code in the same commit. No code is ever merged here.
  const order: Order | null =
    loadedOrder && loadedOrder.id === orderId
      ? (() => {
          const snapshotOrder = snapshot && snapshot.order?.id === orderId ? snapshot.order : null;
          const snapshotPayment = snapshotOrder?.payment as
            (Order["payment"] & { capturedAmountPaise?: number }) | undefined;
          const loadedCaptured = (
            loadedOrder.payment as Order["payment"] & { capturedAmountPaise?: number }
          )?.capturedAmountPaise;
          // The tracking projection can omit receipt evidence; never let its
          // payment block overwrite a captured amount already on the order.
          const capturedAmountPaise = snapshotPayment?.capturedAmountPaise ?? loadedCaptured;
          // Never let a stale/disagreeing projection downgrade a server-paid
          // order: top-level `paymentStatus` completed/captured (or any paid
          // marker already on the loaded order) outranks a snapshot "pending".
          // A refunded marker still wins everywhere.
          const rawStatuses = [
            (loadedOrder as Order & { paymentStatus?: unknown }).paymentStatus,
            (snapshotOrder as (typeof snapshotOrder & { paymentStatus?: unknown }) | null)
              ?.paymentStatus,
            loadedOrder.payment?.status,
            snapshotPayment?.status,
          ];
          const normalizedStatuses = rawStatuses.map((value) =>
            typeof value === "string" ? value.trim().toLowerCase() : "",
          );
          const serverPaid = normalizedStatuses.some((value) =>
            ["paid", "completed", "captured"].includes(value),
          );
          const isRefunded = normalizedStatuses.includes("refunded");
          // Refunded outranks every other marker, including a stale snapshot
          // "paid": otherwise the merged order reads as paid again (stepper
          // refund copy, delivery-code eligibility) for money already returned.
          const mergedPaymentStatus = isRefunded
            ? "refunded"
            : serverPaid
              ? "paid"
              : snapshotPayment?.status;
          // A tracking snapshot must never REGRESS a newer order the page
          // already adopted (e.g. the cancellation response). Null/undefined
          // projection fields used to overwrite real values (resurrecting the
          // delivery code, re-offering "Complete payment" and resetting
          // cancelledAt/cancellationStatus).
          const snapshotFields = Object.fromEntries(
            Object.entries(snapshotOrder ?? {}).filter(
              ([, value]) => value !== undefined && value !== null,
            ),
          );
          const loadedStatus = resolveOrderStatus(loadedOrder);
          const loadedCancelled =
            loadedStatus?.kind === "cancelled" || loadedStatus?.kind === "failed";
          return {
            ...loadedOrder,
            ...snapshotFields,
            ...(snapshot?.deliveryPartner !== undefined &&
            snapshotFields.deliveryPartner === undefined
              ? { deliveryPartner: snapshot.deliveryPartner }
              : {}),
            payment: {
              ...loadedOrder.payment,
              ...(snapshotPayment ?? {}),
              ...(mergedPaymentStatus !== undefined ? { status: mergedPaymentStatus } : {}),
              ...(capturedAmountPaise !== undefined ? { capturedAmountPaise } : {}),
            } as Order["payment"],
            // Once cancelled on this screen, an older snapshot cannot reopen it.
            status: loadedCancelled ? loadedOrder.status : (snapshot?.status ?? loadedOrder.status),
            ...(loadedCancelled
              ? {
                  cancelledAt: (loadedOrder as any).cancelledAt,
                  cancellationStatus: (loadedOrder as any).cancellationStatus,
                }
              : {}),
          };
        })()
      : null;
  const trackingState = usePorterLiveTracking(order);
  // Legacy/malformed docs can carry no status (or a flat string): every read
  // below goes through the normalized meta so the page renders the honest
  // unknown copy instead of throwing into the error boundary.
  const orderStatus = resolveOrderStatus(order);
  // Loop: no fabricated fallback — a missing store phone must hide the call
  // button, never dial a hardcoded number that isn't the restaurant.
  const storePhone = useStorePhone(order);

  // Shared retry for both the hard failure state and the non-blocking notice.
  // With a cached order on screen the retry must not blank the page back to
  // the skeleton; with nothing to show it must.
  const retryLoad = React.useCallback(() => {
    setLoadState((prev) =>
      prev.uid === uid
        ? { ...prev, loading: !prev.order, error: null }
        : { uid, order: null, loading: true, error: null },
    );
    setReloadToken((value) => value + 1);
  }, [uid]);

  React.useEffect(() => {
    if (!hydrated) return;
    let cancelled = false;
    // A load for a NEW identity starts from nothing: the cached order belongs
    // to the account that just left, so an ok(null) below must read as
    // not-found instead of preserving it. For the same identity the cached
    // order stays protected from a genuine miss.
    setLoadState((prev) =>
      prev.uid === uid
        ? { ...prev, error: null }
        : { uid, order: null, loading: true, error: null },
    );
    void orderRepository
      .getOrder(orderId)
      .then((res) => {
        if (cancelled) return;
        setLoadState((prev) => {
          // A late answer for the previous identity never lands in the new one.
          if (prev.uid !== uid) return prev;
          if (res.success) {
            return { ...prev, order: res.data ?? prev.order, loading: false };
          }
          return { ...prev, loading: false, error: toUserMessage(res) };
        });
      })
      .catch(() => {
        // Rejection must end loading — otherwise the skeleton spins forever.
        if (cancelled) return;
        setLoadState((prev) =>
          prev.uid === uid
            ? { ...prev, loading: false, error: "We couldn't load this order. Please try again." }
            : prev,
        );
      });
    return () => {
      cancelled = true;
    };
  }, [hydrated, orderId, reloadToken, uid]);

  if (!hydrated || loadingOrder) return <TrackSkeleton />;

  // A failed read is not an absent order. The customer gets the real reason
  // and a retry instead of a false "Order not found".
  if (loadError && !order) {
    return (
      <ProtectedRoute>
        <AppShell title="Track order" backTo="/orders" showTabs={false} showTopBar>
          <FailureState title="Couldn't load this order" message={loadError} onRetry={retryLoad} />
        </AppShell>
      </ProtectedRoute>
    );
  }

  if (!order) {
    return (
      <ProtectedRoute>
        <AppShell title="Track order" backTo="/orders" showTabs={false} showTopBar>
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

  // Developer simulation handler to advance status
  const handleDevAdvanceStatus = () => {
    void HapticService.impact("medium");
    const statusSequence = [
      { code: "ORDER_PLACED", label: "Order placed — awaiting kitchen confirmation" },
      { code: "KITCHEN_PREPARING", label: "Grilling in Kitchen" },
      { code: "OUT_FOR_DELIVERY", label: "Out for Delivery" },
      { code: "DELIVERED", label: "Delivered & Enjoyed" },
    ];
    const currentIndex = statusSequence.findIndex((s) => s.code === orderStatus.code);
    const nextIndex = (currentIndex + 1) % statusSequence.length;
    const nextStatus = statusSequence[nextIndex];

    setLoadState((prev) =>
      prev.uid === uid && prev.order
        ? {
            ...prev,
            order: {
              ...prev.order,
              status: {
                ...prev.order.status,
                code: nextStatus.code,
                label: nextStatus.label,
              },
            },
          }
        : prev,
    );
  };

  const shortOrderNum = order.shortCode || order.id?.slice(-6).toUpperCase() || "Order";
  const addressText = order.address?.line1 || order.address?.label || "Delivery Destination";

  // Real outlet + destination coordinates only — no default store/drop
  // coordinates. Without them the map is replaced by an honest caption.
  const storeCoords = trackingState.storeLocation;
  const dropCoords = trackingState.dropLocation;
  // A cancelled, refunded or delivered order has no route to show. Drawing a map
  // with an "Assigning Courier…" card for a cancelled order implied delivery was
  // still in progress, which is a trust bug, not a cosmetic one.
  const isLiveForMap =
    !orderStatus.terminal &&
    !trackingState.isDelivered &&
    !trackingState.isCancelled &&
    !(order as any).deliveredAt &&
    !["cancelled", "canceled", "delivered", "refunded", "completed"].includes(
      (orderStatus.code ?? "").toLowerCase(),
    ) &&
    !["cancelled", "canceled", "delivered", "refunded"].includes(
      (order.deliveryStatus ?? "").toLowerCase(),
    );
  const hasRouteCoords =
    isLiveForMap &&
    storeCoords != null &&
    Number.isFinite(storeCoords.lat) &&
    Number.isFinite(storeCoords.lng) &&
    dropCoords != null &&
    Number.isFinite(dropCoords.lat) &&
    Number.isFinite(dropCoords.lng);

  /**
   * A6-c11 item 2: the receipt's bottom row may claim "paid" ONLY when the
   * server's own receipt stamp backs it (`resolveReceiptMoney`). An unpaid cash
   * order (CASH_PENDING / PAY_AT_STORE / method "cod") and an online order still
   * inside the "confirming" window therefore read "Amount Due" / "Order Total"
   * in neutral ink — the same words the downloadable receipt already prints, so
   * screen and receipt cannot diverge. A counter-UPI walk-in is paid at the
   * till: its server stamp earns the same success ink and the "Paid at counter
   * (UPI)" label, never a cash-collection or online-capture claim.
   */
  const receiptMoney = resolveReceiptMoney(order);
  const receiptTotal = {
    label: receiptMoney.totalLabel,
    amount: receiptMoney.total,
    paid:
      receiptMoney.source === "capture" ||
      receiptMoney.source === "cash_collected" ||
      receiptMoney.source === "counter_upi",
  };

  return (
    <ProtectedRoute>
      <AppShell
        title={`Order #${shortOrderNum}`}
        backTo="/orders"
        showTabs={false}
        showTopBar
        rightSlot={
          <button
            aria-label="Refresh status"
            onClick={() => void trackingHook.refresh()}
            className="flex h-11 w-11 items-center justify-center rounded-full text-text-primary hover:bg-bg-secondary cursor-pointer"
          >
            <RefreshCw
              className={`h-4.5 w-4.5 ${trackingHook.status === "refreshing" ? "animate-spin" : ""}`}
              aria-hidden
            />
          </button>
        }
      >
        <div className="mx-auto max-w-[540px] space-y-5 px-4 pb-16 pt-4">
          {/* Live-update health: a failing poll used to render nowhere, so the
              page silently showed stale stages. A paused state keeps the last
              known truth visible without inventing a status update. */}
          {(trackingHook.status === "error" || trackingHook.status === "offline") && (
            <div
              data-testid="tracking-pause-banner"
              role="status"
              className="flex items-center gap-3 rounded-2xl border border-divider bg-surface p-4"
            >
              <p className="flex-1 text-sm leading-relaxed text-text-secondary">
                {trackingHook.status === "offline"
                  ? "You're offline — live updates are paused. Showing the last known status."
                  : trackingHook.snapshot
                    ? "Live updates are having trouble — showing the last known status."
                    : (trackingHook.error ?? "Live status is unavailable right now.")}
              </p>
              {trackingHook.snapshot && (
                <button
                  type="button"
                  onClick={() => void trackingHook.refresh()}
                  className="min-h-11 shrink-0 rounded-full bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground cursor-pointer hover:bg-primary-hover"
                >
                  Retry
                </button>
              )}
            </div>
          )}
          {/* A cached order may still render when its read failed. Dropping the
              error silently made the stale copy look live and the timeline
              simply vanish; keep the order, say so, and offer a retry. */}
          {loadError && order && (
            <div
              role="status"
              data-testid="order-refresh-notice"
              className="flex items-center gap-3 rounded-2xl border border-divider bg-surface p-4"
            >
              <p className="flex-1 text-sm leading-relaxed text-text-secondary">{loadError}</p>
              <button
                type="button"
                onClick={retryLoad}
                className="min-h-11 shrink-0 cursor-pointer rounded-full bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground hover:bg-primary-hover"
              >
                Retry
              </button>
            </div>
          )}
          {/* 1. 4-Stage Visual Progress Stepper */}
          <DeliveryStepTracker
            tracking={trackingState}
            // Loop: the sandbox stepper fakes Delivered locally with no server
            // write — DEV-only. Prod customers must never self-advance status.
            onAdvanceDevStatus={import.meta.env.DEV ? handleDevAdvanceStatus : undefined}
          />

          <DeliveryCodeCard order={order} orderId={orderId} />

          {/* 2. Live route map — real outlet + destination coordinates only, and
              only while the order is still live. Otherwise the stage diagram
              above stands alone with an honest caption. */}
          {!isLiveForMap ? null : hasRouteCoords ? (
            <LiveOrderMap
              tracking={trackingState}
              storeName={order.store?.name || "Burgonomics Outlet"}
              customerAddressText={addressText}
            />
          ) : (
            <div className="space-y-1.5 rounded-3xl border border-divider bg-surface p-6 text-center shadow-md">
              <p className="type-title-large text-text">Live location unavailable</p>
              <p className="text-sm leading-relaxed text-text-secondary">
                {trackingState.isTakeawayOrDineIn
                  ? "The map appears once outlet coordinates are confirmed."
                  : "The map appears once outlet and delivery coordinates are confirmed."}
              </p>
            </div>
          )}

          {/* 3. Rider Contact Card & Support Escalation CTAs. Hidden once the
              order is over: offering a rider card and "assigning courier" for a
              cancelled order implied a delivery still in progress. Also hidden
              until payment lands: an unpaid order has no courier, and the card
              still said "Assigned rider — Assigning Courier..." beside the
              "kitchen has not received this order" notice. */}
          {isLiveForMap &&
            trackingState.paymentState !== "unpaid" &&
            trackingState.paymentState !== "confirming" && (
              <RiderContactCard
                tracking={trackingState}
                storePhone={storePhone}
                onOpenSupport={() =>
                  void navigate({
                    to: "/support",
                    search: order ? { orderId: order.id } : {},
                  })
                }
              />
            )}

          {/* 3b. Payment truth outranks the staged kitchen timeline (CUS-16).
              An unpaid online order never reaches the kitchen, so the grace
              card (which says the kitchen has it) must not render. */}
          {trackingState.paymentState === "unpaid" ||
          trackingState.paymentState === "confirming" ? (
            <UnpaidOrderCard
              order={order}
              paymentState={trackingState.paymentState}
              onOrderCancelled={adoptServerOrder}
            />
          ) : (
            // Owner policy 2026-11-18: self-serve cancel up to PREPARING and
            // before a rider is assigned (no 60-second timer).
            <CancellationGraceCard
              order={order}
              onOrderCancelled={adoptServerOrder}
              onCancelRefused={() => {
                // A 409 (rider just assigned / order moved on) leaves our local
                // copy stale: reload the order and tracking snapshot so the
                // Cancel button reconciles to what the server sees.
                retryLoad();
                void trackingHook.refresh();
              }}
            />
          )}

          {/* 4. Expandable Order Receipt Accordion. This is the customer-facing
              receipt, not a GST tax invoice (the real invoice is generated by
              InvoiceDownloadButton). Legacy docs may carry no item lines, which
              must read as 0 Items, not as a fabricated 1. */}
          <div className="rounded-3xl border border-divider bg-surface shadow-md overflow-hidden">
            <button
              type="button"
              onClick={() => {
                void HapticService.selection();
                toggleReceipt();
              }}
              aria-expanded={receiptOpen}
              aria-controls="order-receipt-panel"
              className="flex min-h-11 w-full items-center justify-between gap-3 p-4 text-left transition-colors hover:bg-bg-secondary cursor-pointer"
            >
              <div className="flex items-center gap-3">
                <Receipt className="h-4.5 w-4.5 shrink-0 text-primary-text" aria-hidden />
                <div className="min-w-0">
                  <h3 className="type-title-large text-text">View Order Receipt</h3>
                  <p className="text-sm leading-relaxed text-text-secondary tabular-nums">
                    {order.items?.length ?? 0} {(order.items?.length ?? 0) === 1 ? "Item" : "Items"}{" "}
                    •{" "}
                    {receiptMoney.total === null
                      ? receiptMoney.totalLabel
                      : formatINR(receiptMoney.total)}
                  </p>
                </div>
              </div>
              {receiptOpen ? (
                <ChevronUp className="h-4 w-4 shrink-0 text-text-secondary" aria-hidden />
              ) : (
                <ChevronDown className="h-4 w-4 shrink-0 text-text-secondary" aria-hidden />
              )}
            </button>

            {receiptOpen && (
              <div
                id="order-receipt-panel"
                className="space-y-4 border-t border-divider bg-bg-secondary/40 p-4"
              >
                <div className="space-y-2.5">
                  {order.items?.map((item, i) => {
                    // Prices come from the SAME verified paise as the invoice:
                    // never float unitPrice × quantity, and never a line price
                    // the server food subtotal did not reconcile. No verified
                    // prices means no price column at all.
                    const price = receiptMoney.itemPrices[i];
                    return (
                      <div key={i} className="flex justify-between gap-3 text-sm">
                        <span className="font-medium text-text">
                          {item.quantity}x {item.name}
                        </span>
                        {price ? (
                          <span className="font-semibold tabular-nums text-text">
                            {formatINR(price.linePaise / 100)}
                          </span>
                        ) : null}
                      </div>
                    );
                  })}
                </div>

                <div
                  data-testid="receipt-breakdown"
                  className="space-y-2 border-t border-divider pt-3 text-sm text-text-secondary"
                >
                  {/* Same signed rows as the invoice: discounts are negative,
                      GST is informational, fees only when the server priced
                      them. A cancelled order contributes no rows. */}
                  {receiptMoney.rows.map((row, i) => (
                    <div
                      key={`${row.label}-${i}`}
                      data-informational={row.informational ? "true" : undefined}
                      className="flex justify-between gap-3"
                    >
                      <span>{row.label}</span>
                      <span className="tabular-nums">{formatINR(row.amount)}</span>
                    </div>
                  ))}
                  <div className="flex justify-between gap-3 border-t border-divider pt-3 text-base font-semibold text-text">
                    <span>{receiptTotal.label}</span>
                    <span
                      data-testid="receipt-total-amount"
                      className={`text-sm font-semibold tabular-nums ${
                        receiptTotal.paid ? "text-success" : "text-text"
                      }`}
                    >
                      {receiptTotal.amount === null ? "—" : formatINR(receiptTotal.amount)}
                    </span>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </AppShell>
    </ProtectedRoute>
  );
}

// -- Unpaid / confirming payment ------------------------------------

/**
 * CUS-16. The order document exists before Razorpay opens, so closing the
 * sheet leaves an unpaid online order. This card states that plainly and
 * offers the two real paths: finish the payment, or cancel the order. It
 * reuses the existing payment route and `ordersService.cancelOrder`; nothing
 * is invented and no status is written here beyond the server's cancel.
 */
function UnpaidOrderCard({
  order,
  paymentState,
  onOrderCancelled,
}: {
  order: Order;
  paymentState: "unpaid" | "confirming";
  onOrderCancelled?: (order: Order) => void;
}) {
  const navigate = useNavigate();
  const [busy, setBusy] = React.useState(false);
  const [confirmOpen, setConfirmOpen] = React.useState(false);
  // A zero-payable order (fully discounted / free) has nothing to complete:
  // the gateway refuses amount <= 0, so the pay CTA would be a dead end that
  // ends up marking the order payment-failed. Mirror the order details
  // screen: no-payment-due copy, only the cancel path (W20-R1 F01).
  const zeroPayable = orderPayableAmount(order) === 0;

  const handleCancel = async () => {
    setBusy(true);
    try {
      const res = await ordersService.cancelOrder(order.id);
      if (res.success && res.data) {
        useOrdersStore.getState().upsert(res.data);
        onOrderCancelled?.(res.data);
        toast.success("Order cancelled.");
      } else {
        const message = !res.success ? res.error.message : undefined;
        toast.error(message || "We couldn't cancel this order. Please try again.");
      }
    } catch (err) {
      // A thrown transport error must still release the button and surface an
      // honest failure; otherwise it stays "Cancelling…" forever.
      console.error("[track] unpaid order cancel failed:", err);
      toast.error("We couldn't cancel this order. Please try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      data-testid="unpaid-order-card"
      className="space-y-4 rounded-3xl border border-warning/40 bg-warning/10 p-5 shadow-md"
    >
      <div className="space-y-1">
        <h3 className="type-title-large text-text">
          {paymentState === "confirming"
            ? "Confirming payment"
            : zeroPayable
              ? "No payment due"
              : "Payment not completed"}
        </h3>
        <p className="text-sm leading-relaxed text-text-secondary">
          {paymentState === "confirming"
            ? "We're confirming your payment with the bank. This usually takes a few seconds — please don't pay again. The kitchen starts only after payment is confirmed."
            : zeroPayable
              ? "There is nothing to pay for this order. You can cancel it if you no longer need it."
              : "This order has not been paid, so the kitchen has not received it. Complete the payment to send it, or cancel the order."}
        </p>
      </div>

      {paymentState === "unpaid" && (
        <div className="grid gap-2.5 sm:grid-cols-2">
          {!zeroPayable && (
            <Link
              to="/payment"
              search={{ orderId: order.id }}
              className="flex min-h-11 items-center justify-center rounded-xl bg-primary px-3 py-2.5 text-sm font-semibold text-primary-foreground transition-colors hover:bg-primary-hover"
            >
              Complete payment
            </Link>
          )}
          <button
            type="button"
            data-testid="cancel-unpaid-order"
            onClick={() => setConfirmOpen(true)}
            disabled={busy}
            className="flex min-h-11 items-center justify-center rounded-xl border border-divider bg-surface px-3 py-2.5 text-sm font-semibold text-text transition-colors hover:bg-bg-secondary disabled:opacity-50"
          >
            {busy ? "Cancelling…" : "Cancel order"}
          </button>
        </div>
      )}
      <CancelOrderDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        onConfirm={() => void handleCancel()}
      />
    </div>
  );
}

// -- Customer self-serve cancellation (owner policy 2026-11-18) ---------------

/**
 * Statuses the server ranks <= PREPARING (`customerCancel.ts` STATUS_RANK):
 * PLACED / ORDER_PLACED / PENDING (0), CONFIRMED / ACCEPTED (1), PREPARING (2).
 * KITCHEN_PREPARING is deliberately excluded: it is unranked on the server and
 * refused with 409.
 */
export const CANCELLABLE_STATUS_CODES = new Set([
  "PLACED",
  "ORDER_PLACED",
  "PENDING",
  "CONFIRMED",
  "ACCEPTED",
  "PREPARING",
]);

/**
 * Delivery legs that mean a rider is committed to the order, mirroring server
 * `RIDER_ASSIGNED_LEGS` (`customerCancel.ts`). A bare `dispatched` leg is a
 * booking without an assigned rider and stays cancellable.
 */
const RIDER_ASSIGNED_DELIVERY_LEGS = new Set([
  "driver_allocated",
  "rider_assigned",
  "manually_assigned",
  "in_transit",
]);

/**
 * Statuses where the customer can no longer self-serve cancel but the store can
 * still help: rider-assigned pre-ready orders, unranked KITCHEN_PREPARING, and
 * READY / READY_FOR_PICKUP. Picked-up / out-for-delivery and terminal orders
 * render no card here (the rider contact card already owns the road leg).
 */
const CALL_STORE_STATUS_CODES = new Set([
  ...CANCELLABLE_STATUS_CODES,
  "KITCHEN_PREPARING",
  "READY",
  "READY_FOR_PICKUP",
]);

function hasNonEmptyText(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Client mirror of server `hasAssignedRider`, extended to the rider fields this
 * client also reads: non-empty rider name/phone (top-level or on `delivery`),
 * or a `deliveryStatus` in an assigned/in-transit leg. `deliveryPartner.name`
 * is intentionally NOT treated as a rider — it carries the courier brand name
 * (e.g. "Shadowfax") before any rider is assigned.
 */
export function hasOrderRiderAssigned(order: Order): boolean {
  const doc = order as Order & {
    riderName?: unknown;
    riderPhone?: unknown;
    delivery?: { riderName?: unknown; riderPhone?: unknown; status?: unknown };
  };
  if (hasNonEmptyText(doc.riderName) || hasNonEmptyText(doc.riderPhone)) return true;
  if (hasNonEmptyText(doc.delivery?.riderName) || hasNonEmptyText(doc.delivery?.riderPhone)) {
    return true;
  }
  const leg = String(doc.deliveryStatus || doc.delivery?.status || "").toLowerCase();
  return RIDER_ASSIGNED_DELIVERY_LEGS.has(leg);
}

/**
 * Owner product decision (18 Nov 2026): self-serve cancellation stays open
 * while the order is non-terminal, no later than PREPARING, and before a rider
 * is assigned — NOT for a fixed 60-second timer. The server still re-checks
 * ownership, status and rider assignment in its transaction and can refuse
 * with 409 (surfaced verbatim by `handleCancel` below).
 */
export function isOrderCancellableOnClient(order: Order): boolean {
  const status = resolveOrderStatus(order);
  if (
    status.terminal ||
    status.kind === "cancelled" ||
    status.kind === "failed" ||
    status.kind === "completed"
  ) {
    return false;
  }
  return CANCELLABLE_STATUS_CODES.has(status.code.toUpperCase()) && !hasOrderRiderAssigned(order);
}

interface CancellationGraceCardProps {
  order: Order;
  /** Route reloads its state with the cancelled order the service returns. */
  onOrderCancelled?: (order: Order) => void;
  /** Route reloads fresh order/tracking truth after a server refusal. */
  onCancelRefused?: () => void;
}

/**
 * Cancellation card rendered beneath the tracker for non-unpaid orders.
 *
 * Owner policy 2026-11-18: the customer can cancel themselves until a rider is
 * assigned and while the order is PREPARING or earlier — there is no 60-second
 * countdown. When the window closes by status or rider assignment, the only
 * honest affordance left is contacting the store / support.
 */
export function CancellationGraceCard({
  order,
  onOrderCancelled,
  onCancelRefused,
}: CancellationGraceCardProps) {
  const storePhone = useStorePhone(order);
  const [busy, setBusy] = React.useState(false);
  const [confirmOpen, setConfirmOpen] = React.useState(false);
  const [cancelError, setCancelError] = React.useState<string | null>(null);

  const statusMeta = resolveOrderStatus(order);
  const statusCode = statusMeta.code.toUpperCase();
  // A captured online payment changes what the card may promise: the server
  // queues a PENDING refund that staff must approve, so a paid order must
  // never read "free of charge" without naming the store confirmation.
  // Unpaid / cash orders keep today's copy — no money is at stake.
  const isPaidOnline = orderPaymentState(order) === "paid";
  // Counter UPI is paid at the till (no gateway): it needs the "returned at the
  // counter" copy instead of an in-app/gateway refund promise. Unpaid and cash
  // orders keep their existing wording.
  const counterUpiPaid = isPaidCounterUpiOrder(order);
  const canCancel = isOrderCancellableOnClient(order);
  const showCallStore =
    !canCancel &&
    !statusMeta.terminal &&
    statusMeta.kind !== "cancelled" &&
    statusMeta.kind !== "failed" &&
    CALL_STORE_STATUS_CODES.has(statusCode);

  // Copy-only stage explanation: nothing ticks once per second because the
  // window no longer closes on a clock countdown.
  const isPlacedStage =
    statusCode === "PLACED" || statusCode === "ORDER_PLACED" || statusCode === "PENDING";

  // Delivered / cancelled / out-for-delivery orders render no cancel UI.
  if (!canCancel && !showCallStore) return null;

  // Loop: staff-entered store phones must never become one-tap dial links.
  const safeStorePhone = storePhone && isSafeTelNumber(storePhone) ? storePhone : undefined;

  // W5-R1-F1: order help must run through a channel that really handles orders.
  // `APP.supportWhatsApp` is the franchise-deck line — `support/data/channels.ts`
  // labels it "Franchise enquiries" with "not order support" — so it must never
  // appear as a tracking CTA. The support source of truth offers two real
  // order channels: the in-app ticket (deep-linked with this order below) and
  // the monitored mailbox. Both are prefilled with the order reference so the
  // reply can be traced; `orderNumber` is the store-issued number when the
  // backend sends one, the short code is what this page already shows as "#…",
  // and the raw id is the honest last resort — never an invented label.
  const explicitOrderNumber = (order as Order & { orderNumber?: string }).orderNumber;
  const orderIdLabel = explicitOrderNumber
    ? `#${explicitOrderNumber}`
    : order.shortCode
      ? `#${order.shortCode}`
      : order.id;
  const emailSupportHref = `mailto:${APP.supportEmail}?subject=${encodeURIComponent(
    `Order help — ${orderIdLabel}`,
  )}`;

  // Honest copy (see CANCEL_PAID_ORDER_COPY): the client only flips the
  // order status — a captured payment is refunded only once the store
  // confirms, applied outside the app.
  const handleCancel = async () => {
    if (busy) return;
    setBusy(true);
    setCancelError(null);
    let res: Awaited<ReturnType<typeof ordersService.cancelOrder>>;
    try {
      res = await ordersService.cancelOrder(order.id);
    } catch {
      res = {
        success: false,
        error: {
          code: "CANCEL_REQUEST_FAILED",
          message: "We couldn't cancel this order. Please call the store.",
        },
      };
    } finally {
      setBusy(false);
    }
    if (res.success && res.data) {
      // Keep the orders store coherent with the CANCELLED doc the service
      // just persisted, then reload the route state.
      useOrdersStore.getState().upsert(res.data);
      onOrderCancelled?.(res.data);
      toast.success(
        counterUpiPaid
          ? COUNTER_UPI_CANCEL_PENDING_COPY
          : isPaidOnline
            ? "Order cancelled. Any payment will be refunded once the store confirms."
            : "Order cancelled.",
      );
    } else {
      // `res.success && res.data` leaves ApiSuccess<null> in the else branch,
      // so the failure message must be read behind an explicit !success check.
      // The server's own refusal (e.g. a captured payment the store must
      // handle) is surfaced verbatim — never replaced with a generic failure.
      const failureMessage = !res.success ? res.error.message : undefined;
      const message = failureMessage || "We couldn't cancel this order. Please call the store.";
      setCancelError(message);
      toast.error(message);
      // Server refused (e.g. 409 rider just assigned or order moved past
      // PREPARING): refresh route state so our button matches server truth.
      onCancelRefused?.();
    }
  };

  if (canCancel) {
    const stageWindowCopy = isPlacedStage
      ? "You can cancel this order until a rider is assigned."
      : "Kitchen is preparing your order — you can still cancel before a rider is assigned.";
    const refundOrFeeCopy = counterUpiPaid
      ? `You can still cancel. ${COUNTER_UPI_RETURN_PENDING_COPY}`
      : isPaidOnline
        ? "You can still cancel. Any payment will be refunded once the store confirms."
        : isPlacedStage
          ? "Cancel free of charge before the kitchen starts grilling."
          : "Cancel free of charge before a rider is assigned.";

    return (
      <div
        data-testid="cancellation-grace-card"
        className="space-y-4 rounded-3xl border border-divider bg-surface p-5 shadow-md"
      >
        <div className="flex items-center gap-3">
          <span className="rounded-2xl bg-warning/10 p-2 text-warning">
            <Clock className="h-4 w-4" aria-hidden />
          </span>
          <div className="min-w-0 space-y-1">
            <h3 className="type-title-large text-text">Cancel your order</h3>
            <p className="text-sm leading-relaxed text-text-secondary">{stageWindowCopy}</p>
            <p className="text-sm leading-relaxed text-text-secondary">{refundOrFeeCopy}</p>
          </div>
        </div>

        <button
          type="button"
          data-testid="cancel-order-button"
          onClick={() => setConfirmOpen(true)}
          disabled={busy}
          className="min-h-11 w-full rounded-xl border border-divider bg-bg-secondary py-2.5 text-sm font-semibold text-text transition-colors hover:bg-surface cursor-pointer disabled:opacity-60"
        >
          {busy ? "Cancelling…" : "Cancel Order"}
        </button>
        <CancelOrderDialog
          open={confirmOpen}
          onOpenChange={setConfirmOpen}
          onConfirm={() => void handleCancel()}
          paid={isPaidOnline || counterUpiPaid}
          counterUpi={counterUpiPaid}
        />
        {cancelError ? (
          <p data-testid="cancel-error" role="alert" className="text-sm leading-relaxed text-error">
            {cancelError}
          </p>
        ) : null}
      </div>
    );
  }

  return (
    <div
      data-testid="grace-expired-card"
      className="space-y-4 rounded-3xl border border-divider bg-surface p-5 shadow-md"
    >
      <div className="flex items-center gap-3">
        <span className="rounded-2xl bg-bg-secondary p-2 text-text-secondary">
          <Clock className="h-4 w-4" aria-hidden />
        </span>
        <div className="min-w-0">
          <h3 className="type-title-large text-text">Cancellation window closed</h3>
          <p className="text-sm leading-relaxed text-text-secondary">
            {hasOrderRiderAssigned(order)
              ? "A rider is assigned to this order — contact the store or use Help & Support below and the store will decide what can still be done."
              : "The kitchen has your order — contact the store or use Help & Support below for any change or cancellation."}
          </p>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-2.5">
        {safeStorePhone ? (
          <a
            href={`tel:${safeStorePhone}`}
            data-testid="call-store-link"
            className="flex min-h-11 items-center justify-center gap-1.5 rounded-xl bg-bg-secondary px-2 py-2.5 text-sm font-semibold text-text transition-colors hover:bg-surface"
          >
            <Phone className="h-3.5 w-3.5 shrink-0 text-primary-text" aria-hidden />
            <span>Need changes? Call Store</span>
          </a>
        ) : (
          <span className="self-center text-sm italic text-text-secondary">
            Store phone unavailable
          </span>
        )}

        {/* W5-R1-F1: the primary CTA is the in-app ticket — the only support
            channel actioned end-to-end in the app — and no franchise WhatsApp
            line appears on an order surface. */}
        <Link
          to="/support"
          search={{ topic: "order", orderId: order.id }}
          data-testid="raise-ticket-link"
          className="flex min-h-11 items-center justify-center gap-1.5 rounded-xl bg-primary px-2 py-2.5 text-sm font-semibold text-primary-foreground transition-colors hover:bg-primary-hover"
        >
          <FileText className="h-3.5 w-3.5 shrink-0" aria-hidden />
          <span>Raise Support Ticket</span>
        </Link>

        {/* Same escalation in writing, for customers who prefer email. */}
        <a
          href={emailSupportHref}
          data-testid="email-support-link"
          className="col-span-2 flex min-h-11 items-center justify-center gap-1.5 rounded-xl border border-divider bg-bg-secondary px-2 py-2.5 text-sm font-semibold text-text transition-colors hover:bg-surface"
        >
          <Mail className="h-3.5 w-3.5 shrink-0 text-primary-text" aria-hidden />
          <span>Email Support</span>
        </a>
      </div>
      {cancelError ? (
        <p data-testid="cancel-error" role="alert" className="text-sm leading-relaxed text-error">
          {cancelError}
        </p>
      ) : null}
    </div>
  );
}

function TrackSkeleton() {
  return (
    <AppShell title="Track Order" backTo="/orders" showTabs={false} showTopBar>
      <div className="mx-auto max-w-[540px] space-y-4 px-4 py-4">
        <Skeleton className="h-40 w-full rounded-3xl" />
        <Skeleton className="h-64 w-full rounded-3xl" />
        <Skeleton className="h-28 w-full rounded-3xl" />
      </div>
    </AppShell>
  );
}
