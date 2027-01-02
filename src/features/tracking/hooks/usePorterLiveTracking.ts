import { useState, useEffect, useMemo } from "react";
import type { Order } from "@/features/orders";
import { DEFAULT_COURIER_NAME, courierDisplayName } from "@/features/orders/utils/courierName";
import { orderPayableAmount } from "@/features/orders/models";
import { orderPaymentState, type CustomerPaymentState } from "@/features/orders/utils/paymentState";
import { resolveOrderStatus } from "@/features/orders/utils/orderStatusMeta";
import {
  COUNTER_UPI_CANCEL_PENDING_COPY,
  COUNTER_UPI_RETURN_COMPLETED_COPY,
  counterUpiReturnState,
} from "@/features/orders/utils/refundCopy";
import { useStoreSelection } from "@/features/stores/state/storeStore";
import { selectObservedOffline, useAppConfig } from "@/core/state/appConfigStore";

export interface GeoCoordinates {
  lat: number;
  lng: number;
}

export interface PorterTrackingState {
  currentStage: 1 | 2 | 3 | 4;
  stageName: string;
  stageDescription: string;
  /** Minutes until order.estimatedAt — negative when past estimate, null when none. */
  etaMinutes: number | null;
  /** Real outlet coordinates — null when the order carries none. */
  storeLocation: GeoCoordinates | null;
  /** Real destination coordinates — null when the order carries none. */
  dropLocation: GeoCoordinates | null;
  riderLocation: GeoCoordinates | null;
  riderName?: string;
  riderPhone?: string;
  riderVehicleNumber?: string;
  partnerName: string;
  trackingUrl?: string;
  /** True only for dine-in: table service, never counter pickup. */
  isDineIn: boolean;
  /** Table chosen at checkout for dine-in orders, when the order carries it. */
  tableNumber?: string;
  /** Takeaway OR dine-in (both are non-delivery); `isDineIn` picks the copy. */
  isTakeawayOrDineIn: boolean;
  isDelivered: boolean;
  isCancelled: boolean;
  isReconnecting: boolean;
  /** Server-derived payment state; unpaid/confirming stages are honest. */
  paymentState: CustomerPaymentState;
  /**
   * True when a delivery order is READY_FOR_PICKUP but no courier has
   * collected it. UI must not turn this into an "out for delivery" claim.
   */
  awaitingCourier: boolean;
  /** True while a carrier-cancelled booking is waiting for a replacement rider. */
  isRiderRebooking?: boolean;
}

/**
 * Real coordinates only — a non-finite / missing / stringy value yields null
 * so the UI can hide the map instead of pointing at an invented location.
 */
function toCoords(lat: unknown, lng: unknown): GeoCoordinates | null {
  // Finite is not enough: lat 999 / lng 999 would pin the map to a place that
  // cannot exist. Real coordinates only, within their valid ranges.
  if (!Number.isFinite(lat as number) || !Number.isFinite(lng as number)) return null;
  if (Math.abs(lat as number) > 90 || Math.abs(lng as number) > 180) return null;
  return { lat: lat as number, lng: lng as number };
}

/**
 * ETA is derived from the only real source: order.estimatedAt (written at
 * placement). No stage constants — an order without an estimate has no ETA.
 * Signed value: negative minutes mean the estimate has passed (overdue).
 */
function minutesUntilEstimate(estimatedAt?: string): number | null {
  if (!estimatedAt) return null;
  const ts = Date.parse(estimatedAt);
  if (!Number.isFinite(ts)) return null;
  const minutes = Math.round((ts - Date.now()) / 60_000);
  // Normalize -0 so exact-zero estimates compare equal to +0 everywhere.
  return minutes === 0 ? 0 : minutes;
}

/**
 * Derives normalized 4-stage tracking state from an Order model
 */
export function getTrackingStateFromOrder(order: Order | null): PorterTrackingState {
  // No fabricated coordinates: without real finite values these stay null and
  // the route renders "Live location unavailable" instead of a fake map.
  let storeLocation = toCoords(order?.store?.lat, order?.store?.lng);
  // Outlet identified but not coordinate-snapshotted at placement: resolve it
  // from the already-loaded outlet registry by the PUBLIC store id only
  // (`store.id`, then the order's top-level `storeId`). A bare branch link
  // cannot be matched against the registry any more — the client does not
  // carry that mapping and must never invent it — so it yields null here.
  // Real registry entries only — an unknown id still yields null (no pin).
  if (!storeLocation) {
    const outletRef = order?.store?.id || (order as unknown as { storeId?: unknown })?.storeId;
    if (typeof outletRef === "string" && outletRef) {
      try {
        const matched = useStoreSelection.getState().stores.find((s) => s.id === outletRef);
        if (
          matched &&
          Number.isFinite(matched.lat) &&
          Number.isFinite(matched.lng) &&
          Math.abs(matched.lat) <= 90 &&
          Math.abs(matched.lng) <= 180
        ) {
          storeLocation = { lat: matched.lat, lng: matched.lng };
        }
      } catch {
        // Store registry unavailable (SSR / test harness) — keep null.
      }
    }
  }

  const isDineIn = order?.fulfillment === "dinein";
  const tableNumber =
    typeof order?.tableNumber === "string" && order.tableNumber.trim()
      ? order.tableNumber.trim()
      : undefined;
  const isTakeaway = order?.fulfillment === "takeaway" || isDineIn;
  // Normalize once: a persisted legacy order can carry a flat-string status
  // with no .code/.kind, and a cached CANCELLED/DELIVERED/REFUNDED row must
  // render its real terminal stage before the server read arrives.
  const status = resolveOrderStatus(order);
  const rawStatusCode = (status.code || "ORDER_PLACED").toUpperCase();
  const statusKind = status.kind;
  // A completed rebook writes needsRebook:false + an active deliveryStatus and
  // rider identity, but leaves the old RIDER_CANCELLED status code until the
  // next kitchen/delivery event. Do not keep telling the customer a cancelled
  // courier is being replaced once a replacement rider is actually bound.
  const deliveryStatusLower = String(
    (order as any)?.deliveryStatus || (order as any)?.delivery?.status || "",
  ).toLowerCase();
  const liveRiderIdentity = Boolean(
    (typeof (order as any)?.riderName === "string" && (order as any).riderName.trim()) ||
    (typeof (order as any)?.riderPhone === "string" && (order as any).riderPhone.trim()) ||
    (typeof (order as any)?.delivery?.riderName === "string" &&
      (order as any).delivery.riderName.trim()) ||
    (typeof (order as any)?.delivery?.name === "string" && (order as any).delivery.name.trim()),
  );
  const rawIsRiderCancelled =
    rawStatusCode === "RIDER_CANCELLED" || rawStatusCode === "NO_RIDERS_FOUND";
  const deliveryProviderLower = String((order as any)?.delivery?.provider || "")
    .trim()
    .toLowerCase();
  const isSelfDelivery =
    deliveryStatusLower === "manually_assigned" ||
    deliveryProviderLower === "in_house" ||
    deliveryProviderLower === "inhouse" ||
    deliveryProviderLower === "self" ||
    deliveryProviderLower === "manual";
  const hasLiveRebookedRider =
    rawIsRiderCancelled &&
    (order as any)?.needsRebook !== true &&
    [
      "dispatched",
      "in_transit",
      "driver_allocated",
      "rider_assigned",
      "manually_assigned",
    ].includes(deliveryStatusLower) &&
    liveRiderIdentity;
  const statusCode = hasLiveRebookedRider
    ? deliveryStatusLower === "in_transit"
      ? "OUT_FOR_DELIVERY"
      : "READY_FOR_PICKUP"
    : rawStatusCode;
  const effectiveStatusKind = hasLiveRebookedRider ? "in_progress" : statusKind;
  // The counter reference is whatever the outlet actually identifies orders
  // by — a backend order number or the short code already shown in the
  // header. There is no PIN/OTP field anywhere in the order model; copy must
  // never invent one.
  const orderReference =
    (order as (Order & { orderNumber?: string }) | null)?.orderNumber ?? order?.shortCode ?? null;
  // The real courier the order carries, or the neutral fallback. Customer copy
  // never asserts a provider brand the order does not name.
  const partnerName = isSelfDelivery ? "Burgonomics In-House Fleet" : courierDisplayName(order);
  const hasNamedCourier = partnerName !== DEFAULT_COURIER_NAME;
  // Refund claims are only made when the SERVER wrote a refund marker. The
  // marker is not confined to the nested payment block: webhooks write
  // top-level `paymentStatus` and dotted `payment.status` too, and a nested
  // "pending" that disagrees must not hide it (same read as orderPaymentState).
  const paymentStatuses = [
    order?.payment?.status,
    (order as (Order & Record<string, unknown>) | null)?.paymentStatus,
    (order as (Order & Record<string, unknown>) | null)?.["payment.status"],
  ].map((status) => (typeof status === "string" ? status.trim().toLowerCase() : ""));
  const serverRefunded = paymentStatuses.includes("refunded");
  // Counter UPI was paid at the till: its cancellation is a store-return, not
  // a gateway refund. The server's review/completion stamp picks the wording.
  const counterUpiReturn = counterUpiReturnState(order);
  // An online order created before Razorpay opened is NOT confirmed until the
  // server records the payment. Never advance a kitchen stage on status alone.
  const paymentState = orderPaymentState(order);

  const addressLat = (order?.address as any)?.lat ?? (order as any)?.deliveryAddress?.lat;
  const addressLng = (order?.address as any)?.lng ?? (order as any)?.deliveryAddress?.lng;
  const addressLocation = toCoords(addressLat, addressLng);
  // Takeaway / dine-in: the outlet IS the destination, so reuse the real
  // outlet coordinates rather than inventing a drop point.
  const dropLocation = addressLocation ?? (isTakeaway ? storeLocation : null);

  let stage: 1 | 2 | 3 | 4 = 1;
  let stageName = "Order placed — awaiting kitchen confirmation";
  let stageDescription = "We have your order. The kitchen has not confirmed it yet.";
  // READY is a kitchen milestone, not a dispatch event: keep it distinct from
  // a courier actually being on the way.
  let awaitingCourier = false;

  // A carrier RIDER_CANCELLED is non-terminal (the server parks the booking
  // for rebooking) and its code contains "CANCEL". It must NOT fall into the
  // terminal "Order Cancelled" branch below; tell the customer the truth
  // while a replacement rider is arranged. Once a replacement rider is bound
  // (or the payment marker is fully refunded), that rebook copy must not
  // shadow the live stage / money truth.
  const isRebookingRiderCancel = rawIsRiderCancelled && !hasLiveRebookedRider;

  // REFUNDED/REFUNDING are terminal for tracking: neither kitchen nor courier
  // is still progressing. The status catalog normalizes REFUNDED to the
  // cancelled kind (terminal), so this is decided BEFORE the generic cancelled
  // branch below - otherwise a normalized refund order reads "Order Cancelled"
  // and the refund copy is unreachable. Exact codes only: a partial refund can
  // coexist with a live order and must keep progressing.
  const refundCode = statusCode === "REFUNDED" || statusCode === "REFUNDING" ? statusCode : null;

  if (
    (effectiveStatusKind === "cancelled" && !isRebookingRiderCancel) ||
    (statusCode.includes("CANCEL") && !isRebookingRiderCancel) ||
    refundCode ||
    (isRebookingRiderCancel && serverRefunded)
  ) {
    return {
      currentStage: 1,
      stageName:
        refundCode === "REFUNDED"
          ? "Order Refunded"
          : refundCode === "REFUNDING"
            ? "Refund in Progress"
            : "Order Cancelled",
      stageDescription:
        counterUpiReturn === "returned"
          ? COUNTER_UPI_RETURN_COMPLETED_COPY
          : counterUpiReturn === "pending"
            ? COUNTER_UPI_CANCEL_PENDING_COPY
            : refundCode === "REFUNDED"
              ? "This order was refunded. Your refund has been released; banks usually credit it within 5–7 business days."
              : refundCode === "REFUNDING"
                ? "Your refund is being processed. This order is no longer in progress."
                : serverRefunded
                  ? "This order was cancelled. Your refund has been initiated."
                  : "This order was cancelled.",
      awaitingCourier: false,
      // A cancelled order has nothing left to estimate.
      etaMinutes: null,
      storeLocation,
      dropLocation,
      riderLocation: null,
      partnerName,
      isDineIn,
      tableNumber,
      isTakeawayOrDineIn: isTakeaway,
      isDelivered: false,
      isCancelled: true,
      isReconnecting: false,
      paymentState,
    };
  }

  if (effectiveStatusKind === "failed" || statusCode.includes("FAIL")) {
    // A FAILED order is terminal and non-progressing — it previously fell
    // through to the stage-1 "Order placed — awaiting kitchen confirmation"
    // state with a bouncing active step, promising preparation that ended.
    return {
      currentStage: 1,
      stageName: "Order Failed",
      stageDescription: "This order could not be completed. Contact support if you need help.",
      awaitingCourier: false,
      etaMinutes: null,
      storeLocation,
      dropLocation,
      riderLocation: null,
      partnerName,
      isDineIn,
      tableNumber,
      isTakeawayOrDineIn: isTakeaway,
      isDelivered: false,
      isCancelled: true,
      isReconnecting: false,
      paymentState,
    };
  }

  // CUS-16: a pending online order has no kitchen stage. Show the real payment
  // state and, while the gateway/webhook is still landing, "confirming" —
  // never "payment failed" for someone who just paid.
  if (paymentState === "unpaid" || paymentState === "confirming") {
    // A zero-payable order has no payment to complete; pointing at a pay CTA
    // that cannot exist would be a dead end (W20-R1 F01).
    const zeroPayable =
      paymentState === "unpaid" && order !== null && orderPayableAmount(order) === 0;
    return {
      currentStage: 1,
      stageName:
        paymentState === "unpaid"
          ? zeroPayable
            ? "No payment due"
            : "Payment not completed"
          : "Confirming payment",
      stageDescription:
        paymentState === "unpaid"
          ? zeroPayable
            ? "There is nothing to pay for this order. You can cancel it below if you no longer need it."
            : "Your payment didn't complete, so the kitchen has not received this order. Complete payment or cancel it below."
          : "We're confirming your payment with the bank. This usually takes a few seconds — please don't pay again.",
      awaitingCourier: false,
      etaMinutes: null,
      storeLocation,
      dropLocation,
      riderLocation: null,
      partnerName,
      isDineIn,
      tableNumber,
      isTakeawayOrDineIn: isTakeaway,
      isDelivered: false,
      isCancelled: false,
      isReconnecting: false,
      paymentState,
    };
  }

  // Courier cancelled by the carrier while the order is still active and being
  // rebooked: keep the customer's order alive, hide the cancelled rider's
  // contact details, and state that another rider is being arranged. Placed
  // after the payment-truth branch so an unpaid order still shows payment.
  if (isRebookingRiderCancel) {
    return {
      currentStage: 3,
      stageName: "Courier cancelled - arranging another rider",
      stageDescription:
        "The assigned courier cancelled this delivery. We're arranging another rider for your order.",
      awaitingCourier: true,
      isRiderRebooking: true,
      etaMinutes: minutesUntilEstimate(order?.estimatedAt),
      storeLocation,
      dropLocation,
      riderLocation: null,
      partnerName,
      isDineIn,
      tableNumber,
      isTakeawayOrDineIn: isTakeaway,
      isDelivered: false,
      isCancelled: false,
      isReconnecting: false,
      paymentState,
    };
  }

  // Terminal completion outranks every in-progress substring: a coarse code
  // can still read OUT_FOR_DELIVERY (or DELIVERY_COMPLETED) after handover,
  // and the server kind is the authority the order model promises. Checking
  // DELIVER/COMPLETE last used to park such orders at stage 3 forever.
  const isCompletedStatus =
    effectiveStatusKind === "completed" ||
    statusCode === "DELIVERED" ||
    statusCode === "PICKED_UP" ||
    statusCode === "COMPLETED" ||
    statusCode.endsWith("_COMPLETED") ||
    statusCode.endsWith("_DELIVERED") ||
    (!isTakeaway && (deliveryStatusLower === "delivered" || Boolean((order as any)?.deliveredAt)));
  const isCourierInTransit = !isTakeaway && deliveryStatusLower === "in_transit";
  if (isCompletedStatus) {
    stage = 4;
    if (isDineIn) {
      // Dine-in is table service: there is no counter pickup and no doorstep.
      stageName = tableNumber ? `Served at Table ${tableNumber}` : "Served at your table";
      stageDescription = "Your meal was served at your table. Thanks for dining with us.";
    } else {
      stageName = isTakeaway ? "Collected at Counter" : "Delivered at Doorstep";
      stageDescription = "Your order was handed over. Thanks for ordering.";
    }
  } else if (
    isCourierInTransit ||
    statusCode.includes("OUT_FOR_DELIVERY") ||
    statusCode.includes("IN_TRANSIT") ||
    statusCode.includes("DELIVERY") ||
    statusCode.includes("DISPATCH") ||
    statusCode.includes("TRANSIT")
  ) {
    stage = 3;
    if (isDineIn) {
      stageName = "Serving at your table";
      stageDescription = tableNumber
        ? `Your food is on its way to Table ${tableNumber}.`
        : "Your food is on its way to your table.";
    } else {
      stageName = isTakeaway
        ? "Packed & Ready for Counter Pickup"
        : hasNamedCourier
          ? `Out for Delivery with ${partnerName}`
          : "Out for Delivery";
      stageDescription = isTakeaway
        ? orderReference
          ? `Your food is packed warm. Show order reference #${orderReference} at the counter.`
          : "Your food is packed warm. Show this screen's order reference at the counter."
        : `${partnerName} is en-route with your insulated food pack.`;
    }
  } else if (
    statusCode.includes("PREPAR") ||
    statusCode.includes("KITCHEN") ||
    statusCode.includes("BAK")
  ) {
    stage = 2;
    stageName = "Preparing your order";
    stageDescription = "The kitchen is preparing your burgers.";
  } else if (statusCode.includes("READY") || statusCode.includes("AWAITING")) {
    // READY_FOR_PICKUP means the kitchen finished — it does NOT mean a
    // courier is carrying the order. Stage 3 is shared with dispatch, so
    // carry an explicit flag for the UI instead of inferring it from copy.
    stage = 3;
    awaitingCourier = !isTakeaway;
    if (isDineIn) {
      stageName = "Ready to serve at your table";
      stageDescription = tableNumber
        ? `Your food is ready and will be served at Table ${tableNumber}.`
        : "Your food is ready and will be served at your table.";
    } else {
      stageName = isTakeaway ? "Packed & ready for counter pickup" : "Packed & awaiting courier";
      stageDescription = isTakeaway
        ? orderReference
          ? `Your food is packed warm. Show order reference #${orderReference} at the counter.`
          : "Your food is packed warm. Show this screen's order reference at the counter."
        : "Ready at outlet; courier not dispatched.";
    }
  } else if (statusCode === "CONFIRMED" || statusCode === "ACCEPTED") {
    stage = 1;
    stageName = "Order confirmed";
    stageDescription = "The kitchen accepted your order and will start preparing it shortly.";
  }

  // Rider coordinates — only when the backend actually provides live GPS.
  // No fabricated interpolation: when GPS is unavailable, riderLocation stays
  // null and the UI must show "live location unavailable" instead of a fake pin.
  const rawRiderLoc = (order as any)?.delivery?.riderLocation;
  const riderLocation: GeoCoordinates | null =
    stage === 3 &&
    // READY_FOR_PICKUP shares stage 3 but no courier has collected the order
    // yet — a pre-assigned rider's coordinates must not render as a live pin
    // next to "courier not dispatched" copy.
    !awaitingCourier &&
    !isTakeaway &&
    rawRiderLoc?.lat != null &&
    rawRiderLoc?.lng != null &&
    Number.isFinite(rawRiderLoc.lat) &&
    Number.isFinite(rawRiderLoc.lng)
      ? { lat: rawRiderLoc.lat, lng: rawRiderLoc.lng }
      : null;

  const deliveryObj = (order as any)?.delivery || order?.deliveryPartner;

  return {
    currentStage: stage,
    stageName,
    stageDescription,
    // ETA from order.estimatedAt only — no hardcoded stage countdowns.
    etaMinutes: minutesUntilEstimate(order?.estimatedAt),
    storeLocation,
    dropLocation,
    riderLocation,
    // Loop: no fabricated fallback rider — stage 3 with no assigned rider
    // must show "contact upon dispatch", never a fake name/phone/plate.
    riderName:
      deliveryObj?.name || deliveryObj?.riderName || (order as any)?.riderName || undefined,
    riderPhone:
      deliveryObj?.phone || deliveryObj?.riderPhone || (order as any)?.riderPhone || undefined,
    riderVehicleNumber: deliveryObj?.vehicleNumber || deliveryObj?.riderVehicleNumber || undefined,
    partnerName: isSelfDelivery ? "Burgonomics In-House Fleet" : partnerName,
    // Tracking URL only when the real backend provides one — never a
    // fabricated porter.in link derived from the order id.
    trackingUrl: (order as any)?.delivery?.trackingUrl || undefined,
    isDineIn,
    tableNumber,
    isTakeawayOrDineIn: isTakeaway,
    isDelivered: stage === 4,
    isCancelled: false,
    isReconnecting: false,
    paymentState,
    awaitingCourier,
  };
}

export function usePorterLiveTracking(order: Order | null) {
  const observedOffline = useAppConfig(selectObservedOffline);
  const [windowOffline, setWindowOffline] = useState(
    () =>
      typeof window !== "undefined" &&
      typeof navigator !== "undefined" &&
      navigator.onLine === false,
  );
  // ETA (and the payment-confirming window) are clock-derived: without a tick
  // the memo below froze etaMinutes at its first-render value until the order
  // document happened to change again. 30s is finer than the minute display.
  const [nowTick, setNowTick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setNowTick((t) => t + 1), 30_000);
    return () => clearInterval(id);
  }, []);
  // The outlet-registry fallback inside getTrackingStateFromOrder reads
  // useStoreSelection.getState().stores — tracking its identity lets a
  // transient null (registry not loaded yet) recompute into real coords.
  const stores = useStoreSelection((s) => s.stores);

  // Monitor network online / offline
  useEffect(() => {
    const handleOnline = () => setWindowOffline(false);
    const handleOffline = () => setWindowOffline(true);

    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    };
  }, []);

  const isReconnecting = observedOffline || windowOffline;

  const trackingState = useMemo(() => {
    const s = getTrackingStateFromOrder(order);
    return { ...s, isReconnecting };
  }, [order, isReconnecting, stores, nowTick]);

  return trackingState;
}

export default usePorterLiveTracking;
