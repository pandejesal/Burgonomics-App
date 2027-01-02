/**
 * Orders domain models — the frontend contract.
 *
 * Repositories map wire DTOs (PETPOOJA order push responses, KOT
 * callbacks, delivery-partner webhooks) into these types. The UI
 * consumes only these shapes so swapping mocks for the live backend is
 * a repository/service change with zero component edits.
 *
 * Status naming is intentionally *not* hardcoded in the UI. The
 * repository emits a `code` + human-readable `label` + a lifecycle
 * `kind` (`upcoming` / `completed` / `cancelled`). Unknown future codes
 * fall through as `unknown` without breaking any screen.
 */
import type { Money, Iso8601, Id } from "@/core/models";
import type { Fulfillment, Store } from "@/features/stores/models/Store";
import type { CartLine, CartTotals, AppliedPromo } from "@/features/cart/models";
import type { PaymentMethod } from "@/features/payments/models";

export type { CartLine, CartTotals, AppliedPromo };

/** Canonical status codes we handle today. Repository may return others. */
export type KnownOrderStatusCode =
  | "PLACED"
  | "CONFIRMED"
  | "PREPARING"
  | "READY_FOR_PICKUP"
  | "OUT_FOR_DELIVERY"
  | "DELIVERED"
  | "PICKED_UP"
  | "READY_TO_SERVE"
  | "COMPLETED"
  | "CANCELLED"
  | "FAILED";

/**
 * Opaque status code — anything the repository returns. UI must render
 * via `OrderStatusMeta` (label + kind) rather than by matching strings.
 */
export type OrderStatusCode = KnownOrderStatusCode | (string & {});

export type OrderStatusKind =
  "upcoming" | "in_progress" | "completed" | "cancelled" | "failed" | "unknown";

export interface OrderStatusMeta {
  code: OrderStatusCode;
  label: string;
  kind: OrderStatusKind;
  /** True when this is the terminal status of the order. */
  terminal: boolean;
}

/**
 * A single milestone rendered by <OrderTimeline />. Every field is
 * repository-driven — `title`, `description`, and timestamps flow in
 * from the backend so PETPOOJA-specific wording (e.g. "KOT accepted")
 * can be surfaced verbatim.
 */
export interface OrderTimelineStep {
  code: OrderStatusCode;
  title: string;
  description?: string;
  /** Repository-provided timestamp when the step completed. */
  timestamp?: Iso8601;
  state: "completed" | "current" | "future";
}

export type PaymentDisplayStatus =
  "paid" | "pending" | "failed" | "refunded" | "PAY_AT_STORE" | "CASH_PENDING";

export interface OrderPaymentInfo {
  method: PaymentMethod | "cod" | "unknown";
  /** Human-readable label — e.g. "UPI · GPay", "Card ****4242". */
  label: string;
  status: PaymentDisplayStatus;
  transactionId?: string;
  paidAt?: Iso8601;
  /** Server-only refund progress; a refund in flight prevents code disclosure. */
  refundStatus?: string;
}

/** Snapshot of the store at the moment the order was placed. */
export interface OrderStoreSnapshot {
  etaMinutes?: number | null;
  pickupEtaMinutes?: number | null;
  id: Id;
  name: string;
  address: string;
  addressLine1?: string;
  area: string;
  city: string;
  phone: string;
  lat?: number;
  lng?: number;
}

/** Snapshot of the delivery address (delivery orders only). */
export interface OrderAddressSnapshot {
  label: string;
  contactName: string;
  contactPhone: string;
  name?: string;
  phone?: string;
  line1: string;
  line2?: string;
  landmark?: string;
  city: string;
  state: string;
  pincode: string;
  lat?: number;
  lng?: number;
}

/** Placeholder — the real integration owns partner assignment. */
export interface DeliveryPartnerInfo {
  name?: string;
  phone?: string;
  vehicleNumber?: string;
  /** ETA in minutes from now. */
  etaMinutes?: number;
}

export interface Order {
  id: Id;
  /** Human-readable short code shown in the UI (e.g. "BG-24H8K"). */
  shortCode: string;
  status: OrderStatusMeta;
  fulfillment: Fulfillment;

  store: OrderStoreSnapshot;
  /**
   * Server-written partner branch link for this order (top-level on the order
   * document). The client never invents it: it is only ever read back from a
   * document the server created, e.g. to resume payment for that exact order.
   */
  branchId?: string | null;
  address?: OrderAddressSnapshot;
  /** Delivery address mirror (with coords) for downstream partner/dispatch readers. */
  deliveryAddress?: OrderAddressSnapshot;

  /** Read-only snapshot of the cart at placement time. */
  items: CartLine[];
  totals: CartTotals;
  promo?: AppliedPromo | null;
  /** Coupon code stamped on the order document by the server (online and cash). */
  couponCode?: string | null;
  /** Delivery-partner tip (₹) and redeemed loyalty points, as placed. */
  tipAmount?: number;
  loyaltyPointsRedeemed?: number;

  /** Free-text special instructions collected on checkout. */
  notes?: string;
  fulfillmentInstructions?: string;
  tableNumber?: string;
  /**
   * R8: server courier quote id this delivery order was priced from. Written
   * by the client at create (rules allow it), delivery-only; read back by
   * partner/dispatch. Absent off-delivery.
   */
  deliveryQuoteId?: string;
  /** WhatsApp order-alert opt-in, persisted on the order doc (P0-3). */
  whatsappOptIn?: boolean;

  payment: OrderPaymentInfo;
  /** Server-only payment lane marker: "cash" or "razorpay" (read-only to the app). */
  paymentChannel?: "cash" | "razorpay";
  /** For a cash order, the exact paise the rider/counter must collect (M5). */
  cashDuePaise?: number;

  /** Read-only server lifecycle signals. Handover plaintext never belongs in an Order. */
  deliveryOtpConsumedAt?: unknown;
  /** Server-written code-scheme version; 2 means the code is reopenable. */
  deliveryOtpVersion?: number;
  /** Courier-lifecycle stops the server also refuses a handover code on. */
  deliveryStatus?: string | null;
  deliveredAt?: unknown;
  cancelledAt?: unknown;
  cancellationStatus?: string | null;
  refundStatus?: string;
  refundActiveClaim?: unknown;
  refundClaimedAt?: unknown;

  /**
   * Server-written, customer-VISIBLE marker for money we could not apply to
   * this order (A08 B5). Read-only to the client: the server sets it when a
   * captured payment is parked (amount mismatch/unknown, currency mismatch, or
   * a capture against a cancelled/refunded order), because every park
   * collection is brand-only and the payer would otherwise have no self-serve
   * view of their money. The app must never write this field.
   */
  reconciliation?: {
    state: "payment_review";
    /**
     * Ops-facing machine code. Live writers emit exactly one of:
     * confirm_currency_mismatch, confirm_amount_mismatch, confirm_amount_unknown,
     * capture_on_cancelled_order, capture_on_refunded_order. Optional here only
     * because this is an unvalidated read of a server doc; never render it.
     */
    reason?: string;
    razorpayPaymentId?: string | null;
    /**
     * Firestore serverTimestamp(), not an ISO string: the value is a Timestamp
     * object in memory and a `{seconds,nanoseconds}`-shaped map once the
     * persisted orders cache round-trips through JSON. Nothing in the app reads
     * it, so it stays `unknown` rather than inviting a string assumption.
     */
    updatedAt?: unknown;
  } | null;

  placedAt: Iso8601;
  /** Estimated ready / delivery time in ISO. */
  estimatedAt?: Iso8601;
  /** Terminal timestamp (delivered / picked_up / completed / cancelled). */
  completedAt?: Iso8601;
  /**
   * Server-written document clock — every status/ownership lane in
   * `firestore.rules` merge-writes `updatedAt` (Firestore serverTimestamp
   * in memory, `{seconds,nanoseconds}` once the persisted cache round-trips
   * through JSON). Passthrough from the raw order doc (unvalidated — same
   * class as `reconciliation.updatedAt` above): read ONLY for cache
   * freshness ranking in ordersStore; never render it.
   */
  updatedAt?: unknown;

  /** Petpooja POS sync status and details (backend writes lowercase snake_case; legacy fixtures may use TitleCase) */
  petpoojaStatus?:
    | "Pending"
    | "Processing"
    | "Synced"
    | "Failed"
    | "Bypassed"
    | "pending"
    | "pending_retry"
    | "processing"
    | "synced"
    | "failed"
    | "bypassed"
    | (string & {});
  petpoojaDetails?: {
    kotId?: string | null;
    posOrderId?: string | null;
    syncedAt?: string;
    syncError?: string;
    lastAttemptAt?: string;
  };

  /** For delivery orders — populated later by the partner integration. */
  deliveryPartner?: DeliveryPartnerInfo;
  /** Repository metadata pass-through (KOT number, POS refs, …). */
  meta?: Record<string, unknown>;
}

/**
 * Amount the customer still owes on this order, or null when the document
 * does not carry a usable grand total.
 *
 * A negative grand total is NOT a payable amount: `Math.max(0, …)` used to
 * turn it into a PROVEN zero, which every caller reads as "nothing to pay"
 * ("No payment due", `zero_due`). It is the same unusable-document class as
 * an absent or non-finite total (the receipt path rejects it identically), so
 * it fails closed to null and no zero-due classification is derived from it.
 *
 * Owner decision 2026-11-25 (#1): the delivery tip is HIDDEN at launch and is
 * never charged, so a legacy `tipAmount` on an old order must NOT inflate what
 * the customer is asked to pay now.
 *
 * Redeemed points are a discount, so only a finite non-negative number can
 * reduce the total. A negative (or non-finite) value is unusable document
 * data: subtracting it would INCREASE what the customer owes above
 * `grandTotal` and turn a genuine zero-due order into a positive one. It is
 * ignored (treated as 0) rather than propagated.
 */
export function orderPayableAmount(
  order: Pick<Order, "totals" | "loyaltyPointsRedeemed">,
): number | null {
  const grandTotal = order.totals?.grandTotal;
  if (typeof grandTotal !== "number" || !Number.isFinite(grandTotal) || grandTotal < 0) {
    return null;
  }
  const points =
    typeof order.loyaltyPointsRedeemed === "number" &&
    Number.isFinite(order.loyaltyPointsRedeemed) &&
    order.loyaltyPointsRedeemed >= 0
      ? order.loyaltyPointsRedeemed
      : 0;
  return Math.max(0, grandTotal - points);
}

export interface OrderTrackingSnapshot {
  orderId: Id;
  status: OrderStatusMeta;
  /**
   * True when the poll's fresh read FAILED (network/permission/offline) and this
   * snapshot is the last known state, not fresh server truth. The UI must show
   * the stale/offline state instead of "live tracking" for it.
   */
  refreshFailed?: boolean;
  /** Ephemeral live eligibility projection, not a persisted order or code cache. */
  order?: Pick<
    Order,
    | "id"
    | "fulfillment"
    | "payment"
    | "reconciliation"
    | "deliveryOtpConsumedAt"
    | "deliveryOtpVersion"
    | "refundStatus"
    | "refundActiveClaim"
    | "refundClaimedAt"
    | "estimatedAt"
  > & {
    /**
     * Courier-lifecycle signals the owner endpoint also refuses on. Declared
     * here because the shared `Order` model does not carry them; the projection
     * reads them straight from the order document. Never a code or verifier.
     */
    deliveryStatus?: string | null;
    deliveredAt?: unknown;
    cancelledAt?: unknown;
    cancellationStatus?: string | null;
    deliveryPartner?: DeliveryPartnerInfo;
    delivery?: Record<string, unknown>;
    riderName?: string;
    riderPhone?: string;
    needsRebook?: boolean;
  };
  steps: OrderTimelineStep[];
  /** Minutes remaining until estimated ready/delivery time. */
  etaMinutes?: number;
  /** For delivery — populated when partner has been assigned. */
  deliveryPartner?: DeliveryPartnerInfo;
  tableNumber?: string;
  refreshedAt: Iso8601;
}

// -- Repository input / query shapes ----------------------------------

export type OrderHistoryBucket = "ongoing" | "past" | "cancelled";
export type OrderSortKey = "recent" | "oldest" | "amount_high" | "amount_low";

export interface OrderListQuery {
  bucket?: OrderHistoryBucket;
  search?: string;
  sort?: OrderSortKey;
  page?: number;
  pageSize?: number;
  /**
   * Upper bound on server order documents read into the session history
   * window per listOrders cache fill (default 200). Pagination (page,
   * pageSize, hasMore) still pages honestly within the loaded window.
   */
  limitCount?: number;
  /**
   * Explicit user refresh (header button / retry after a degraded read):
   * bypass the once-per-session history cache AND its 30s failure cooldown.
   * Ordinary bucket/sort/search calls leave it unset and keep the cache.
   */
  forceRefresh?: boolean;
}

export interface OrderListResult {
  items: Order[];
  page: number;
  pageSize: number;
  total: number;
  hasMore: boolean;
  /**
   * A6-c11 item 4: the server read failed, but the rows served here come from
   * this account's session cache. The list is usable and the screen must show a
   * NON-BLOCKING "couldn't refresh" notice, never the empty-error state.
   */
  degraded?: true;
}

/** Mapping helper — build a snapshot from an existing Store model. */
export function toStoreSnapshot(store: Store): OrderStoreSnapshot {
  return {
    ...(store.etaMinutes != null ? { etaMinutes: store.etaMinutes } : {}),
    ...(store.pickupEtaMinutes != null ? { pickupEtaMinutes: store.pickupEtaMinutes } : {}),
    id: store.id,
    name: store.name,
    address: store.address,
    area: store.area,
    city: store.city,
    phone: store.phone,
    lat: store.lat,
    lng: store.lng,
  };
}
