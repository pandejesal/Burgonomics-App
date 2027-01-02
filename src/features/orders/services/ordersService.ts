/**
 * OrdersService — order transport for the orders module (hybrid).
 *
 * Every function returns the same `ApiResult<T>` envelope. Order creation is
 * server-only (`OrderRepository.createCashOrder` / `createOnlineDraft`); this
 * service live-reads Firestore `orders` and observes server-owned payment and
 * cancellation truth. It never creates or mints an order document.
 *
 * F24: cancelOrder is now SERVER-FIRST (POST /orders/customerCancel). A direct
 * client status write skipped the server-owned cancellation obligations
 * (durable rider-cancel intent + idempotent Grill-Coins restore) and the
 * rules no longer admit one.
 *
 * KOTs are NOT pushed from here: POST /petpooja/pushOrder is staff-only, so a
 * customer call was a guaranteed 403 hidden in a local outbox. The server owns
 * the push (payment capture/verify for online orders, the order-update trigger
 * after staff accept/bump for COD).
 *
 * Backend map (live):
 *   Firestore `orders` (read-only)       → listOrders / getOrder /
 *                                            finalizePaidOrder
 *   POST /orders/customerCancel (server)  → cancelOrder (F24: ownership +
 *                                            cancellable window re-checked in
 *                                            the status transaction; rider-
 *                                            cancel intent + coin restore)
 *   POST /orders/rate (server)            → submitRating (ownership +
 *                                            rateable window re-checked
 *                                            server-side; 409 when already
 *                                            rated or no longer rateable)
 *   POST /orders/whatsappOptIn (server)    → setWhatsappOptIn (server-stamped
 *                                            whatsappOptInAt + consent_state
 *                                            sync; client never writes flag)
 *   Firestore `orders` (read-only observe)→ finalizePaidOrder /
 *                                            markPaymentFailed (server-truth
 *                                            observation; never writes —
 *                                            paid/failed state is
 *                                            server-owned via verify/webhook)
 *   In-memory ticking                      → DEV-only status progression
 *                                            (compiled OUT of production:
 *                                            release builds never move an
 *                                            order's status on-device)
 *
 * Push / WebSocket surfaces will layer on top of `getTracking` without
 * changing the repository interface (see `OrderRepository.subscribe`).
 */
import { delay, fail, ok, type ApiResult } from "@/core/network/http";
import { httpClient } from "@/core/network/httpClient";
import type {
  Order,
  OrderListQuery,
  OrderListResult,
  OrderStatusCode,
  OrderStatusMeta,
  OrderTrackingSnapshot,
} from "@/features/orders/models";
import { sanitizeOrderSecrets } from "@/features/orders/utils/orderSecrets";
import {
  advanceOrder,
  buildTimeline,
  nextStatusCode,
  normalizeCodeForFulfillment,
  normalizeStatusCode,
  resolveStatus,
  STATUS_CATALOG,
  TIMELINE_RECIPES,
} from "@/features/orders/utils/orderStatusEngine";

// -- Status catalog ---------------------------------------------------
//
// ONE catalog lives in `orderStatusEngine` (the pure status module). This
// service re-exports its resolver so existing `import { resolveStatus } from
// ordersService` callers (OrderRepository, tests) keep working without a
// second copy that can drift out of sync with the engine. UI components read
// from `OrderStatusMeta` so unknown backend codes render as a graceful
// "Update in progress" without a code change.
export { resolveStatus };

// -- Timeline recipes per fulfillment ---------------------------------
//
// ONE definition lives in `orderStatusEngine` (the pure status module) and is
// imported above: the tracking timeline here and the DEV progression engine
// there used to hold identical private copies that could drift apart
// (W25-R1 F03).

// -- Timeline ---------------------------------------------------------
//
// ONE builder lives in `orderStatusEngine` (the pure status module) and is
// imported above: this service used to keep a private copy that normalized
// the current code before matching while the engine's exported copy matched
// raw codes, so the two could drift apart (W29-R1). `buildTimeline` and
// `normalizeCodeForFulfillment` are the engine's implementations; nothing
// here redefines them.

// -- In-memory store --------------------------------------------------
//
// Mock persistence. Real backend replaces this whole layer.

/**
 * Canonical owner uid of an order document: `customerId` when it is a
 * non-empty string, else the LEGACY `userId` fallback (same contract as
 * firestore.rules orderBelongsToCaller). A `userId` that disagrees with a
 * present `customerId` is an alias, never the owner; null means the doc
 * proves no owner at all.
 */
function canonicalOwnerUid(data: Record<string, any>): string | null {
  if (typeof data.customerId === "string" && data.customerId.length > 0) return data.customerId;
  if (typeof data.userId === "string" && data.userId.length > 0) return data.userId;
  return null;
}

/**
 * Ownership gate for single-order reads. Signed-out callers see NOTHING
 * (fail closed) — without a uid no ownership claim can be validated, so the
 * rules are not asked to decide anything. Signed-in callers never see another
 * user's order. A doc with NO ownership fields, or a signed-in caller whose
 * uid is unknown, fails CLOSED too — matching the money-proving paths
 * (missing owner = SERVER_DOC_SHAPE_INVALID). Firestore rules remain the real
 * gate; this is the same contract applied to plain reads.
 * Exported for tests — deleting or weakening this check must break the suite.
 */
export function isOrderVisibleTo(
  data: Record<string, any>,
  myUid: string | null | undefined,
): boolean {
  // Canonical owner first: `customerId` is the owner and `userId` is a LEGACY
  // fallback only while `customerId` is absent/empty (same contract as
  // firestore.rules orderBelongsToCaller). `??` preferred the legacy alias, so
  // an already-migrated doc {customerId: A, userId: B} was refused to its real
  // owner A (deep link: "Order not found" while history listed it).
  const ownerId = canonicalOwnerUid(data);
  if (ownerId && myUid && ownerId !== myUid) return false;
  if (!ownerId) return false; // no provable owner -> visible to no one
  return Boolean(myUid);
}

const orders = new Map<string, Order>();
/** Progression timestamps per order — used to synthesise the timeline. */
const progression = new Map<string, Partial<Record<OrderStatusCode, string>>>();
/**
 * Uids whose Firestore history was already merged into `orders` for the
 * active cache scope. Cleared with the rest of the cache on account change.
 */
const historyFetchedFor = new Set<string>();

/**
 * A6-c11 item 4 — bound for the ONE order-history read.
 *
 * This was a fixed 1.5 s race against `setTimeout`. On the network class the
 * app ships to (3G, cold cache, 30+ past orders) the query legitimately takes
 * 2–4 s, so the timer won and the screen told the customer "We couldn't load
 * your orders" while the rest of the app worked. The race is kept (an unbounded
 * await can hang for ever) but with room for a real slow read, and a failed or
 * timed-out read now DEGRADES to the cache that is already on screen instead of
 * presenting a hard failure.
 */
export const HISTORY_READ_TIMEOUT_MS = 10_000;

/** After a failed history read, do not re-hang the UI on every keystroke. */
export const HISTORY_RETRY_COOLDOWN_MS = 30_000;

/**
 * Default bound on a single Firestore order-history read into the session
 * cache (200 orders covers far more than the 10-per-page Orders screen's
 * typical browsing depth while never pulling an all-time lifetime history).
 */
export const DEFAULT_ORDER_HISTORY_READ_LIMIT = 200;

/** Epoch ms before which a retry of the failed history read is pointless. */
let historyRetryAfterMs = 0;

// -- Auth-scoped session cache ---------------------------------------
//
// `orders`, `progression` and `historyFetchedFor` are a
// PER-ACCOUNT session cache. Serving them across an account change (logout
// + login, or a stale auth restore without a page reload) would leak one
// customer's orders, timeline clock and retry id into another's screens.
// Every public entry re-anchors the cache to the CURRENT auth UID through
// `syncCacheScope`; a scope change drops all cached state so the next read
// refetches server truth for the new account. Guests keep the legacy
// logged-out behavior on their own "guest" scope. Late in-flight results
// (a fetch that resolved after the account changed) compare their captured
// uid against `auth.currentUser` before touching the cache — a mismatch is
// discarded, never merged.

/** Active cache scope; null until the first entry observes auth state. */
let cacheScope: string | null = null;

function scopeKeyFor(user: { uid: string } | null | undefined): string {
  return user ? `uid:${user.uid}` : "guest";
}

/**
 * Re-anchor the module caches to the current auth UID. Clears orders,
 * progression, the history marker and any failed-persist retry id when the
 * account changed; no-op otherwise. Call once at the top of every public
 * entry, passing the `currentUser` from that entry's own firebase import.
 */
function syncCacheScope(user: { uid: string } | null | undefined): void {
  const key = scopeKeyFor(user);
  if (cacheScope === key) return;
  orders.clear();
  progression.clear();
  historyFetchedFor.clear();
  // A new account (or a return to an old one) gets its own attempt: the
  // cooldown from another scope's failed read must not suppress this one.
  historyRetryAfterMs = 0;
  cacheScope = key;
}

/**
 * Lifecycle rank for the "cannot downgrade" gate in `markPaymentFailed`.
 * PLACED is the only pre-confirmation state a failed payment may be
 * observed against; CONFIRMED and everything the kitchen/partner writes
 * after it are paid-path states the server owns. (Terminal/settled-off
 * codes are refused earlier via the status catalog.)
 */
const CONFIRMATION_RANK: Record<string, number> = {
  PLACED: 0,
  // ORDER_PLACED is the legacy alias of PLACED (normalizeCodeForFulfillment
  // maps it to the same first recipe step), so it ranks with it: a failed
  // payment observed against it must rehydrate, not read as ORDER_TERMINAL.
  ORDER_PLACED: 0,
  ACCEPTED: 1,
  CONFIRMED: 1,
  KITCHEN_PREPARING: 2,
  PREPARING: 2,
  READY_FOR_PICKUP: 2,
  READY_TO_SERVE: 2,
  OUT_FOR_DELIVERY: 3,
  DELIVERED: 4,
  PICKED_UP: 4,
  COMPLETED: 4,
};

/**
 * Client-side status progression — DEV ONLY.
 *
 * Advances a status one step every ~30s so local work without a KDS bump
 * still shows movement. ZERO-MOCK policy: production builds must never
 * fabricate order status on-device. Real statuses are written by the
 * server (`functions` orderStatus bump, dispatch webhooks) and the Partner
 * KDS, and arrive through `refreshOrder` / `onSnapshot`. The guard is a
 * compile-time constant, so release bundles drop the whole branch.
 */
const CLIENT_STATUS_TICK_ENABLED: boolean = import.meta.env.DEV === true;

function tickOrder(order: Order): Order {
  if (!CLIENT_STATUS_TICK_ENABLED) return order;
  // A document with no usable status is hydrated as the honest unknown meta.
  // There is no known progress to advance FROM: ticking it would fabricate
  // kitchen steps from elapsed time alone (the recipe index starts at -1 and
  // the elapsed-time jump then lands mid-recipe). Leave it unknown.
  const statusCode = order.status?.code;
  if (!statusCode || statusCode === "UNKNOWN") return order;
  const times = progression.get(order.id) ?? {};
  const result = advanceOrder(order, Date.now(), times as Record<string, string>, 30);
  if (!result.advanced) {
    return order;
  }
  // Loop: never auto-complete by timer alone. A tick that lands on a
  // terminal state (DELIVERED/COMPLETED) with no real backend event fakes
  // handover — the customer stops expecting food that never arrived, and
  // the closed ticket removes recourse. Real completions arrive via
  // partner/server writes (KDS bump, verifyDeliveryOtp). Hold pre-terminal.
  if (result.order.status?.terminal && !order.status?.terminal) {
    return order;
  }
  progression.set(order.id, result.timestamps as Partial<Record<OrderStatusCode, string>>);
  orders.set(order.id, result.order as Order);
  return result.order as Order;
}

function shortCode(id: string): string {
  return `BG-${id.slice(-6).toUpperCase()}`;
}

/** Unwrap ISO strings and Firestore serverTimestamps; anything else → null. */
const TRACKING_DELIVERY_TEXT_KEYS = [
  "status",
  "provider",
  "providerName",
  "partnerName",
  "name",
  "riderName",
  "phone",
  "riderPhone",
  "vehicleNumber",
  "riderVehicleNumber",
  "trackingUrl",
] as const;

/**
 * Whitelist courier display fields for live tracking snapshots so courier status,
 * rider identity, and GPS coordinates stay fresh without ever copying unknown bags
 * or legacy handover OTP fields.
 */
function projectTrackingDelivery(rawDelivery: unknown): Record<string, unknown> | undefined {
  if (!rawDelivery || typeof rawDelivery !== "object" || Array.isArray(rawDelivery)) {
    return undefined;
  }
  const source = rawDelivery as Record<string, unknown>;
  const projected: Record<string, unknown> = {};
  for (const key of TRACKING_DELIVERY_TEXT_KEYS) {
    const value = source[key];
    if (typeof value === "string" && value.trim()) {
      projected[key] = value;
    }
  }
  const loc = source.riderLocation as { lat?: unknown; lng?: unknown } | undefined;
  if (
    loc &&
    typeof loc === "object" &&
    typeof loc.lat === "number" &&
    typeof loc.lng === "number" &&
    Number.isFinite(loc.lat) &&
    Number.isFinite(loc.lng) &&
    Math.abs(loc.lat) <= 90 &&
    Math.abs(loc.lng) <= 180
  ) {
    projected.riderLocation = { lat: loc.lat, lng: loc.lng };
  }
  return Object.keys(projected).length > 0 ? projected : undefined;
}

function asIso(value: unknown): string | null {
  if (typeof value === "string" && !Number.isNaN(+new Date(value))) return value;
  const ts = value as { toDate?: () => Date } | null;
  if (ts && typeof ts.toDate === "function") {
    const d = ts.toDate();
    if (!Number.isNaN(+d)) return d.toISOString();
  }
  return null;
}

/**
 * F7 — normalize a live Firestore doc into the Customer render shape.
 *
 * Server-created cash/COD docs predate the client writer: the doc REF is the
 * order id, but the body may have no `id`, no display `store`, and a
 * serverTimestamp-shaped `placedAt`. Hydrate identity and the timestamp here
 * (never invent a store) so list, tracking and confirmation see the same
 * order the partner app wrote. A doc with no readable timestamp keeps its raw
 * value and is quarantined by the existing shape check instead of rendering
 * with a fabricated date.
 */
function orderFromFirestore(id: string | undefined, data: Record<string, any>): Order {
  const { userId, ...orderData } = data;
  // Real Firestore snapshots expose `id` on the ref. Older test doubles (and
  // pre-F7 docs) carry it only in the body; keep that fallback so a missing
  // snapshot id cannot quarantine an otherwise valid order.
  const resolvedId =
    id ??
    (typeof data.id === "string" ? data.id : undefined) ??
    (typeof data.orderId === "string" ? data.orderId : undefined) ??
    "";
  const placedAt = asIso(data.placedAt) ?? asIso(data.createdAt);

  // Status shape normalization (read-time, no write): legacy documents carry
  // a FLAT STRING `status` ("PREPARING"), some meta objects only a `code`, and
  // malformed/older docs no usable status at all (null, absent, or an object
  // whose code is missing). Passed through raw, a string status has no
  // `.kind`/`.code` — listOrders quarantines the order out of history and
  // tracking reads `status.code` off a string (every step "future") — and a
  // null/absent status makes every `order.status.x` consumer throw (the store
  // upsert, share message, cancel path). This is the data boundary, so the
  // result is ALWAYS a complete meta: the catalog fills what the document does
  // not say, and the honest unknown meta ("Update in progress") is used when
  // nothing is derivable. A complete server meta object is preserved verbatim
  // (custom labels win).
  let statusMeta: OrderStatusMeta;
  const rawStatus: unknown = data.status;
  if (typeof rawStatus === "string" && rawStatus.trim()) {
    statusMeta = resolveStatus(rawStatus.trim().toUpperCase() as OrderStatusCode);
  } else if (rawStatus !== null && typeof rawStatus === "object" && !Array.isArray(rawStatus)) {
    const rawMeta = rawStatus as {
      code?: unknown;
      label?: unknown;
      kind?: unknown;
      terminal?: unknown;
    };
    const rawCode = typeof rawMeta.code === "string" ? rawMeta.code.trim() : "";
    const base = resolveStatus(rawCode ? (rawCode.toUpperCase() as OrderStatusCode) : "UNKNOWN");
    statusMeta = {
      code: rawCode || base.code,
      label: typeof rawMeta.label === "string" && rawMeta.label.trim() ? rawMeta.label : base.label,
      kind:
        typeof rawMeta.kind === "string" && rawMeta.kind
          ? (rawMeta.kind as OrderStatusMeta["kind"])
          : base.kind,
      terminal: typeof rawMeta.terminal === "boolean" ? rawMeta.terminal : base.terminal,
    };
  } else {
    statusMeta = resolveStatus("UNKNOWN");
  }

  // F8 — legacy server-created cash docs carry the backend money names. These
  // are READ-TIME aliases only: no write, no migration, no invented money. A
  // canonical doc (online path or the fixed cash writer) passes through as-is.
  const rawTotals = data.totals;
  const totals =
    rawTotals && typeof rawTotals === "object"
      ? {
          ...rawTotals,
          ...(rawTotals.subtotal === undefined && rawTotals.foodSubtotal !== undefined
            ? { subtotal: rawTotals.foodSubtotal }
            : {}),
          ...(rawTotals.taxes === undefined && rawTotals.gst !== undefined
            ? { taxes: rawTotals.gst }
            : {}),
          ...(rawTotals.packingFee === undefined && rawTotals.packagingFee !== undefined
            ? { packingFee: rawTotals.packagingFee }
            : {}),
        }
      : rawTotals;
  const items = Array.isArray(data.items)
    ? data.items.map((item: any) =>
        item && typeof item === "object" && item.unitPrice === undefined && item.price !== undefined
          ? { ...item, unitPrice: item.price }
          : item,
      )
    : data.items;

  // F2 — normalize the payment block at hydration. A server/legacy doc can omit
  // `payment` (or one of its fields) entirely; the detail route reads
  // `order.payment.status/label` unconditionally, so an unnormalized doc threw
  // on render. Defaults mirror `getTracking` exactly (method "unknown", label
  // "Payment", status "pending"), and an explicit status is preserved.
  const payment = {
    method: "unknown",
    label: "Payment",
    status: "pending",
    ...data.payment,
  };

  // The raw document is spread into the Order: strip the server-owned
  // handover-code family (top level, payment, meta) before it can reach any
  // consumer or the persisted orders cache. Consumed-at/version stay.
  return sanitizeOrderSecrets({
    ...orderData,
    ...(rawTotals !== undefined ? { totals } : {}),
    ...(data.items !== undefined ? { items } : {}),
    id: resolvedId,
    payment,
    status: statusMeta,
    ...(placedAt ? { placedAt } : {}),
  } as Order);
}

/**
 * Record the timeline clock for an order hydrated from Firestore.
 *
 * Replaces the timestamps the DEV ticker used to synthesise: `PLACED` comes
 * from the document, and the current step's time from the server's own status
 * write (`updatedAt`). Missing/odd server values simply leave the step's
 * timestamp blank — the UI omits it rather than showing an invented time.
 */
function seedProgression(id: string, order: Order, server?: Record<string, unknown>): void {
  const times = { ...(progression.get(id) ?? {}) };
  const placedAt = times.PLACED ?? order.placedAt;
  if (!times.PLACED && typeof placedAt === "string") times.PLACED = placedAt;

  const code = order.status?.code;
  const changedAt = asIso(server?.statusChangedAt ?? server?.updatedAt);
  const placedMs = placedAt ? +new Date(placedAt) : 0;
  if (code && code !== "PLACED" && changedAt && (!placedMs || +new Date(changedAt) >= placedMs)) {
    times[code] = changedAt;
    // The timeline reads timestamps by RECIPE code, which is the normalized
    // form (CONFIRMED→PLACED, DELIVERED→COMPLETED for dine-in, …). Stamping
    // only the raw code left the actually-rendered step blank.
    times[normalizeCodeForFulfillment(order.fulfillment, code)] = changedAt;
  }
  progression.set(id, times);
}

// -- Public service ---------------------------------------------------

export const ordersService = {
  /**
   * R24 — paid-order finalization from SERVER TRUTH (read-only).
   *
   * After backend verify confirms that the pending `orders/{id}` doc
   * exists, the old post-payment path re-ran `createOrder` → a FULL
   * `setDoc` over the SAME id. On an existing document that is an UPDATE:
   * `firestore.rules` lets a customer change only `status/completedAt/
   * updatedAt` (cancel) or `whatsappOptIn/updatedAt`, so the write is
   * denied (PERSIST_FAILED on a captured payment) — and wherever a rule
   * would allow it, the client-built payload would clobber server-owned
   * `payment` / `paymentStatus` / `status` / `totals` with client-minted
   * values.
   *
   * This method therefore NEVER writes. It:
   *  1. pins ONE authenticated uid at entry and re-checks it after the
   *     read (R03 scope guard);
   *  2. reads `orders/{confirmedOrderId}` FRESH from the server — not the
   *     session cache (`getOrder` serves memory first) and not a silent
   *     `refreshOrder` (void, swallows failures): neither can PROVE
   *     payment;
   *  3. requires the doc's identity fields to be bound to that uid (the
   *     same customerId/userId binding `firestore.rules` enforces);
   *  4. requires a SERVER-written paid marker (`paymentStatus` /
   *     `payment.status == "completed"` — literals only the server's
   *     finishVerifiedPayment / webhook writes; the client's display enum
   *     has no "completed", and a nested "paid" is a client-written
   *     field that is FLAGGED, never trusted);
   *  5. binds `expectedTransactionId` to the server's own
   *     `payment.razorpayPaymentId` / `payment.transactionId` when the
   *     caller supplies one — a missing or mismatching server value is
   *     flagged, never papered over with the client's payment id;
   *  6. hydrates the canonical order into the per-account cache from the
   *     SERVER document only.
   *
   * Every failure is honest (MISSING_AUTH, MISSING_CONTEXT, NOT_FOUND,
   * NOT_OWNER, AUTH_CHANGED, ORDER_TERMINAL, PAYMENT_NOT_CONFIRMED,
   * TRANSACTION_MISMATCH, SERVER_DOC_SHAPE_INVALID, SERVER_READ_FAILED):
   * no branch mints an order id, writes a doc, or falls back to a
   * client-supplied paid field.
   */
  async finalizePaidOrder(input: {
    confirmedOrderId: string;
    expectedTransactionId?: string;
  }): Promise<ApiResult<Order>> {
    const id = typeof input.confirmedOrderId === "string" ? input.confirmedOrderId.trim() : "";
    if (!id) {
      return fail(
        "MISSING_CONTEXT",
        "A confirmed order id is required to finalize this payment.",
        false,
      );
    }

    const { auth, db } = await import("@/core/config/firebase");
    const startedUser = auth.currentUser;
    // Fail closed for guests: a paid proof must be bound to a signed-in
    // owner (guest checkout is not supported — product decision 2026-09-23).
    if (!startedUser) {
      return fail("MISSING_AUTH", "Please sign in to finish your order.", false);
    }
    const startedUid = startedUser.uid;
    // Drop any other account's caches BEFORE reading (R03).
    syncCacheScope(startedUser);

    // Server read — the ONLY paid proof this method accepts. `getDoc` can be
    // served from the on-device cache while offline; a cached "paid" (or
    // stale "failed") document must never decide this claim.
    let data: Record<string, any>;
    try {
      const { doc, getDocFromServer } = await import("firebase/firestore");
      const snap = await getDocFromServer(doc(db, "orders", id));
      if (!snap.exists()) {
        return fail(
          "NOT_FOUND",
          "We couldn't find this order on the server. Please check your order history.",
          false,
        );
      }
      data = snap.data() as Record<string, any>;
    } catch (err) {
      // A read failure is NOT paid proof. Never fall back to the session
      // cache and never mint an order here — the caller surfaces the
      // honest "payment received, sync pending" state instead.
      const { logger } = await import("@/core/logging/logger");
      logger.warn("ordersService.finalize_server_read_failed", {
        id,
        message: err instanceof Error ? err.message : String(err),
      });
      return fail(
        "SERVER_READ_FAILED",
        "We couldn't confirm your order with the server yet. Please wait a moment and try again — do not pay again.",
        true,
      );
    }

    // Scope/async guard (R03): this read belongs to the session that asked
    // for it. A uid switch mid-flight must never hydrate the NEW
    // account's cache with this document.
    if ((auth.currentUser?.uid ?? null) !== startedUid) {
      syncCacheScope(auth.currentUser);
      return fail(
        "AUTH_CHANGED",
        "Your session changed before the payment could be confirmed. Please check your order history.",
        true,
      );
    }

    // Owner binding: the CANONICAL owner must be the caller. `customerId`
    // owns the doc; `userId` is a legacy fallback only while customerId is
    // absent/empty (firestore.rules orderBelongsToCaller), so a disagreeing
    // alias never owns it. No identity fields at all → shape flag; a foreign
    // owner → NOT_OWNER.
    const ownerUid = canonicalOwnerUid(data);
    if (!ownerUid) {
      return fail(
        "SERVER_DOC_SHAPE_INVALID",
        "The server's order record is missing its owner — payment cannot be confirmed.",
        false,
      );
    }
    if (ownerUid !== startedUid) {
      return fail(
        "NOT_OWNER",
        "This order belongs to a different account. Please check your order history.",
        false,
      );
    }

    // Status shape + terminal gate. Terminal / cancelled / refunded orders
    // are already settled — finalize honestly instead of minting a paid
    // order for them.
    const statusCodeRaw = typeof data.status === "string" ? data.status : data?.status?.code;
    const statusCode = typeof statusCodeRaw === "string" ? statusCodeRaw.trim().toUpperCase() : "";
    if (!statusCode) {
      return fail(
        "SERVER_DOC_SHAPE_INVALID",
        "The server's order record has no readable status — payment cannot be confirmed.",
        false,
      );
    }
    const statusMeta = resolveStatus(statusCode as OrderStatusCode);
    const serverTerminalFlag = data?.status?.terminal === true || data.terminal === true;
    const settledOff =
      statusCode === "CANCELLED" || statusCode === "REFUNDED" || statusCode === "FAILED";
    if (statusMeta.terminal || serverTerminalFlag || settledOff) {
      const label = statusMeta.label.toLowerCase();
      return fail(
        "ORDER_TERMINAL",
        settledOff || statusMeta.kind === "cancelled" || statusMeta.kind === "failed"
          ? `This order was ${label} on the server — it cannot be finalized as a new paid order.`
          : `This order is already ${label} — there is nothing left to finalize.`,
        false,
      );
    }

    // Payment shape coherence. Inconsistent or client-written paid fields
    // are FLAGGED (SERVER_DOC_SHAPE_INVALID) — never trusted as proof.
    const paymentBlock = data.payment;
    const topStatus = data.paymentStatus;
    const paymentShapeOk =
      (topStatus === undefined || typeof topStatus === "string") &&
      (paymentBlock === undefined ||
        (typeof paymentBlock === "object" &&
          paymentBlock !== null &&
          !Array.isArray(paymentBlock))) &&
      (paymentBlock === undefined ||
        paymentBlock.status === undefined ||
        typeof paymentBlock.status === "string");
    if (!paymentShapeOk) {
      return fail(
        "SERVER_DOC_SHAPE_INVALID",
        "The server's order record has malformed payment details — payment cannot be confirmed.",
        false,
      );
    }
    const topNorm = typeof topStatus === "string" ? topStatus.trim().toLowerCase() : undefined;
    const nestedNorm =
      typeof paymentBlock?.status === "string"
        ? paymentBlock.status.trim().toLowerCase()
        : undefined;
    if (
      topNorm !== undefined &&
      nestedNorm !== undefined &&
      (topNorm === "completed") !== (nestedNorm === "completed")
    ) {
      return fail(
        "SERVER_DOC_SHAPE_INVALID",
        "The server's payment records disagree for this order — payment cannot be confirmed from the client.",
        false,
      );
    }
    const paidMarker = topNorm === "completed" || nestedNorm === "completed";
    if (!paidMarker) {
      // A nested "paid" is a CLIENT display literal the old full-setDoc
      // path wrote — flag it rather than trust a client paid field.
      if (nestedNorm === "paid" || topNorm === "paid") {
        return fail(
          "SERVER_DOC_SHAPE_INVALID",
          "This order's paid flag was not written by the server — payment cannot be confirmed.",
          false,
        );
      }
      return fail(
        "PAYMENT_NOT_CONFIRMED",
        "The server hasn't confirmed payment for this order yet. Please wait a moment and try again — do not pay again.",
        true,
      );
    }

    // Expected transaction binding (when the caller has one): the server's
    // own payment id must match. A paid doc with no server-side payment id
    // is a shape inconsistency — flag it instead of falling back to the
    // client-supplied transaction id.
    const expectedTx =
      typeof input.expectedTransactionId === "string" ? input.expectedTransactionId.trim() : "";
    let serverTx = "";
    if (paymentBlock) {
      const raw = paymentBlock.razorpayPaymentId ?? paymentBlock.transactionId;
      if (typeof raw === "string" && raw.trim()) serverTx = raw.trim();
    }
    if (expectedTx) {
      if (!serverTx) {
        return fail(
          "SERVER_DOC_SHAPE_INVALID",
          "The server's order record has no payment id to confirm against.",
          false,
        );
      }
      if (serverTx !== expectedTx) {
        return fail(
          "TRANSACTION_MISMATCH",
          "This order was confirmed against a different payment. Please contact support — do not pay again.",
          false,
        );
      }
    }

    // C02 — amount binding (fail-closed, server values only): when the doc
    // carries BOTH a valid server-stamped pricing total (rupees) and a
    // server-recorded captured amount (paise), they must agree. A mismatch
    // means this confirmation is for a different total — never finalize it
    // as this order's paid proof. Either side absent/unreadable → skip (the
    // backend already bound amount at confirm time; legacy docs predate one
    // side and are owned by the C03/server lane, not invented here).
    const pricingTotal = (data as Record<string, any>)?.pricing?.grandTotal;
    const capturedRaw =
      (paymentBlock as Record<string, any> | undefined)?.capturedAmountPaise ??
      (data as Record<string, any>)?.["payment.capturedAmountPaise"];
    const pricingValid =
      typeof pricingTotal === "number" && Number.isFinite(pricingTotal) && pricingTotal > 0;
    const capturedValid =
      typeof capturedRaw === "number" && Number.isFinite(capturedRaw) && capturedRaw > 0;
    if (
      pricingValid &&
      capturedValid &&
      Math.round(pricingTotal * 100) !== Math.round(capturedRaw)
    ) {
      return fail(
        "SERVER_DOC_SHAPE_INVALID",
        "The server's confirmed amount does not match this order's total — payment cannot be finalized here. Please contact support — do not pay again.",
        false,
      );
    }

    // Canonical render shape — flag a structurally broken doc rather than
    // hydrating a half-order into the UI.
    const placedAt = asIso(data.placedAt);
    const shapeOk =
      typeof data.fulfillment === "string" &&
      ["delivery", "takeaway", "dinein"].includes(data.fulfillment) &&
      typeof data.store === "object" &&
      data.store !== null &&
      Array.isArray(data.items) &&
      typeof data.totals === "object" &&
      data.totals !== null &&
      !!placedAt;
    if (!shapeOk) {
      return fail(
        "SERVER_DOC_SHAPE_INVALID",
        "The server's order record is missing required fields — payment cannot be confirmed.",
        false,
      );
    }

    // Hydrate from SERVER truth only: identity from the doc REF id (never
    // a client-supplied id), payment derived from the server's own markers
    // (no client-minted paidAt/transactionId), then commit to this
    // account's cache. No awaits between the scope check above and here.
    const { userId: _ownerLeak, id: _dataId, ...serverOrder } = data;
    const canonical: Order = {
      ...(serverOrder as Omit<
        Partial<Order>,
        | "fulfillment"
        | "store"
        | "items"
        | "totals"
        | "id"
        | "shortCode"
        | "status"
        | "payment"
        | "placedAt"
        | "estimatedAt"
        | "completedAt"
      >),
      id,
      shortCode:
        typeof data.shortCode === "string" && data.shortCode ? data.shortCode : shortCode(id),
      status: statusMeta,
      fulfillment: data.fulfillment as Order["fulfillment"],
      store: data.store as Order["store"],
      items: data.items as Order["items"],
      totals: data.totals as Order["totals"],
      placedAt,
      estimatedAt: asIso(data.estimatedAt) ?? undefined,
      completedAt: asIso(data.completedAt) ?? undefined,
      payment: {
        // M8 r2: keep the SERVER's payment evidence (notably the nested
        // `capturedAmountPaise`, `razorpayPaymentId` and `verifiedAt`) so the
        // downloaded receipt can prove what was actually captured. Only the
        // display-only fields below are derived; every server field survives.
        ...(paymentBlock && typeof paymentBlock === "object" ? paymentBlock : {}),
        method:
          typeof paymentBlock?.method === "string" &&
          ["online", "cash", "upi", "card", "netbanking", "wallet", "cod"].includes(
            paymentBlock.method,
          )
            ? (paymentBlock.method as Order["payment"]["method"])
            : "unknown",
        label:
          typeof paymentBlock?.label === "string" && paymentBlock.label
            ? paymentBlock.label
            : "Payment",
        // Derived: this method only returns server-proven paid docs.
        status: "paid",
        transactionId: serverTx || undefined,
        // C02 — server-owned timestamp only: `verifiedAt` is written by the
        // server's finishVerifiedPayment/webhook confirm (serverTimestamp).
        // `paidAt` is a client-writable display field on legacy docs — never
        // trusted as paid proof. No verifiedAt → no paidAt (undefined).
        paidAt: asIso(paymentBlock?.verifiedAt) ?? undefined,
      },
    };
    // Same secret boundary as orderFromFirestore: the canonical record is
    // built from the raw server doc, so strip the handover-code family before
    // it is cached or returned.
    const safeCanonical = sanitizeOrderSecrets(canonical);
    orders.set(id, safeCanonical);
    // Keep the timeline clock in step with the server's own timestamps.
    seedProgression(id, safeCanonical, data);
    return ok(safeCanonical);
  },

  async listOrders(
    // `refresh`/`bypassCache` stay accepted as legacy aliases on the query.
    query: OrderListQuery & { refresh?: boolean; bypassCache?: boolean } = {},
    options?: { forceRefresh?: boolean; refresh?: boolean; bypassCache?: boolean },
  ): Promise<ApiResult<OrderListResult>> {
    // An explicit refresh must bypass the once-per-session history cache
    // (and its failure cooldown); ordinary bucket/sort/search calls keep it.
    const forceRefresh = Boolean(
      query.forceRefresh ||
      query.refresh ||
      query.bypassCache ||
      options?.forceRefresh ||
      options?.refresh ||
      options?.bypassCache,
    );
    // eslint-disable-next-line no-useless-assignment -- initial value is a fallback only
    let all: Order[] = [];
    /**
     * True when the server read failed but this account's session cache still
     * has rows: the list is served from cache and the screen shows a
     * non-blocking "couldn't refresh" notice instead of the error state.
     */
    let historyDegraded = false;

    try {
      const { auth, db } = await import("@/core/config/firebase");
      const {
        collection,
        getDocs,
        query: fsQuery,
        where,
        limit: fsLimit,
      } = await import("firebase/firestore");
      // Live incident (75cf5f4): on a fresh page load the route read ran
      // before Firebase Auth finished restoring the persisted session, so
      // `currentUser` was null, no query was issued, and the customer saw
      // "No Orders Found" despite 12 orders. Wait for the initial auth state
      // (guarded: older test doubles do not implement the promise).
      if (typeof auth.authStateReady === "function") {
        await auth.authStateReady().catch(() => undefined);
      }
      // Re-anchor the session cache to the CURRENT account before serving
      // or merging anything (R03): an account change without a reload used
      // to keep serving the previous account's orders from this map.
      syncCacheScope(auth.currentUser);
      const user = auth.currentUser;

      // Session cache: the old code re-downloaded the user's ENTIRE order
      // history on every bucket/sort/search change (each tap = N reads).
      // The in-memory map below is the cache — one fetch per uid per scope;
      // createOrder/cancelOrder mutate the same map, so it stays coherent.
      // (Cross-device orders appear on next reload — documented tradeoff.)
      if (
        user &&
        (forceRefresh || (!historyFetchedFor.has(user.uid) && Date.now() >= historyRetryAfterMs))
      ) {
        const startedUid = user.uid;
        const ordersRef = collection(db, "orders");
        // Bounded session window (default 200, overridable via query.limitCount).
        // `limit` WITHOUT a new `orderBy` deliberately keeps single-field
        // equality (`customerId == uid` or legacy `userId == uid`) so no new
        // composite index is required and rules `orderBelongsToCaller` still
        // proves from `customerId == uid` (or absent `customerId` + `userId`).
        // In-memory page/pageSize/hasMore then paginate within the window, so
        // "load more" never claims rows beyond it.
        const historyLimit =
          typeof query.limitCount === "number" &&
          Number.isFinite(query.limitCount) &&
          query.limitCount > 0
            ? Math.floor(query.limitCount)
            : DEFAULT_ORDER_HISTORY_READ_LIMIT;
        // F3 (W22-R5): `customerId` is the canonical owner and the only alias
        // the orders read rule treats as ownership on its own (`userId` is a
        // legacy fallback only while `customerId` is absent). Querying the
        // legacy alias listed nothing for a guest-migrated order - migration
        // rewrites `customerId` to the permanent uid - and under the tightened
        // rule a `userId` query cannot prove canonical ownership at all.
        const q = fsQuery(ordersRef, where("customerId", "==", startedUid), fsLimit(historyLimit));
        const snapshot = await Promise.race([
          getDocs(q),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error("Firestore timeout")), HISTORY_READ_TIMEOUT_MS),
          ),
        ]);

        // Late result across an auth change (R03): this snapshot was
        // requested by a session that is gone. Drop it instead of seeding
        // the new account's cache, and re-anchor so this call serves the
        // current account's (fresh) scope.
        if (auth.currentUser?.uid !== startedUid) {
          syncCacheScope(auth.currentUser);
          const { logger } = await import("@/core/logging/logger");
          logger.warn("ordersService.history_discarded_stale_auth", {
            startedUid,
          });
        } else {
          const historyDocs: Array<{ id: string; data: Record<string, any> }> = [];
          snapshot.forEach((doc) => {
            historyDocs.push({ id: doc.id, data: doc.data() as Record<string, any> });
          });
          // Legacy orders predate `customerId` and carry only `userId`, so the
          // canonical query above cannot see them. The userId query is
          // BEST-EFFORT: the ownership rule refuses it outright when any
          // returned order has a disagreeing `customerId`, and that refusal
          // must never break canonical history. It runs only when the canonical
          // read found nothing (an account whose history is entirely legacy),
          // so the normal path keeps its single read.
          if (historyDocs.length === 0) {
            try {
              const legacySnap = await Promise.race([
                getDocs(
                  fsQuery(ordersRef, where("userId", "==", startedUid), fsLimit(historyLimit)),
                ),
                new Promise<never>((_, reject) =>
                  setTimeout(() => reject(new Error("Firestore timeout")), HISTORY_READ_TIMEOUT_MS),
                ),
              ]);
              legacySnap.forEach((doc) => {
                historyDocs.push({ id: doc.id, data: doc.data() as Record<string, any> });
              });
            } catch {
              // No legacy rows provable for this account: keep the canonical result.
            }
          }
          const fsOrders: Array<{ order: Order; server: Record<string, any> }> = [];
          for (const { id, data } of historyDocs) {
            // F7: the doc REF is authoritative for id/timestamp on server-
            // created cash orders; the body alone is not a renderable Order.
            fsOrders.push({ order: orderFromFirestore(id, data), server: data });
          }

          // Merge with the memory map (createOrder/cancelOrder writes land here
          // too) and re-anchor the timeline clock to the server's own timestamps.
          for (const { order, server } of fsOrders) {
            // A forced refresh overwrites stale session-cache rows with
            // server truth; a first fetch only fills missing rows.
            if (forceRefresh || !orders.has(order.id)) {
              orders.set(order.id, order);
            }
            seedProgression(order.id, order, server);
          }
          historyFetchedFor.add(startedUid);
        }
      }
    } catch (err) {
      const { logger } = await import("@/core/logging/logger");
      logger.warn("ordersService.history_read_failed", {
        message: err instanceof Error ? err.message : String(err),
      });
      // A6-c11 item 4: a read that failed while this account already has orders
      // in the session cache must NOT present as "no orders" OR as a hard
      // failure. The cached rows stay on screen and the caller shows a
      // non-blocking "couldn't refresh" notice. Only an EMPTY cache is a real
      // failure (there is genuinely nothing to show).
      if (orders.size === 0) {
        return fail(
          "ORDERS_READ_FAILED",
          "We couldn't load your orders. Please check your connection and try again.",
          true,
        );
      }
      historyDegraded = true;
      // Do not re-hang the UI on the same failing read for every keystroke or
      // bucket switch; the cache keeps serving and settings/refresh can retry.
      historyRetryAfterMs = Date.now() + HISTORY_RETRY_COOLDOWN_MS;
    }

    // Advance every order's status before returning.
    all = Array.from(orders.values()).map(tickOrder);

    // Quarantine malformed docs (legacy/guest records missing shape): one bad
    // doc must never wipe the entire history list with a TypeError. Dropped
    // ids go to telemetry instead of the screen. Status is read through the
    // resolver: a legacy row with no usable status is the honest unknown meta
    // (shown as "Update in progress"), not a malformed doc to hide.
    const valid = all.filter((o) => {
      const okShape =
        o &&
        typeof o.id === "string" &&
        typeof (o.status as OrderStatusMeta | undefined)?.kind === "string" &&
        typeof o.placedAt === "string";
      if (!okShape) {
        void import("@/core/logging/logger").then(({ logger }) =>
          logger.warn("ordersService.quarantined_malformed_order", {
            id: (o as { id?: unknown })?.id ?? null,
          }),
        );
      }
      return okShape;
    });

    let filtered = valid;
    if (query.bucket) {
      filtered = filtered.filter((o) => {
        const kind =
          typeof o.status === "string"
            ? resolveStatus((o.status as unknown as string).trim().toUpperCase()).kind
            : (o.status?.kind ?? "unknown");
        if (query.bucket === "ongoing")
          // "unknown" is non-terminal: it belongs with the live orders and
          // renders as "Update in progress", never silently disappears.
          return kind === "upcoming" || kind === "in_progress" || kind === "unknown";
        if (query.bucket === "cancelled") return kind === "cancelled" || kind === "failed";
        return kind === "completed";
      });
    }
    if (query.search) {
      const q = query.search.toLowerCase();
      filtered = filtered.filter(
        (o) =>
          (o.shortCode ?? "").toLowerCase().includes(q) ||
          (o.store?.name ?? "").toLowerCase().includes(q) ||
          (o.items ?? []).some((it) => (it.name ?? "").toLowerCase().includes(q)),
      );
    }

    const sort = query.sort ?? "recent";
    filtered.sort((a, b) => {
      if (sort === "recent") return +new Date(b.placedAt) - +new Date(a.placedAt);
      if (sort === "oldest") return +new Date(a.placedAt) - +new Date(b.placedAt);
      if (sort === "amount_high") return (b.totals?.grandTotal ?? 0) - (a.totals?.grandTotal ?? 0);
      return (a.totals?.grandTotal ?? 0) - (b.totals?.grandTotal ?? 0);
    });

    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 20;
    const start = (page - 1) * pageSize;
    const items = filtered.slice(start, start + pageSize);

    return ok({
      items,
      page,
      pageSize,
      total: filtered.length,
      hasMore: start + items.length < filtered.length,
      ...(historyDegraded ? { degraded: true as const } : {}),
    });
  },

  async getOrder(id: string): Promise<ApiResult<Order | null>> {
    const { auth } = await import("@/core/config/firebase");
    // Same persisted-session race as listOrders: a deep link opened before
    // Auth restored read the doc unauthenticated, was denied, and told the
    // customer the order does not exist.
    if (typeof auth.authStateReady === "function") {
      await auth.authStateReady().catch(() => undefined);
    }
    // The memory map is a per-account cache — re-anchor before reading it
    // so a cached order can never be served to a different account (R03).
    syncCacheScope(auth.currentUser);
    const startedUid = auth.currentUser?.uid ?? null;
    // If not in memory, try fetching from Firestore
    if (!orders.has(id)) {
      try {
        const { db } = await import("@/core/config/firebase");
        const { doc, getDoc } = await import("firebase/firestore");
        const snap = await getDoc(doc(db, "orders", id));
        if (snap.exists()) {
          const data = snap.data() as Record<string, any>;
          const myUid = auth.currentUser?.uid;
          // Auth changed while the fetch was in flight (R03): this raw-id
          // result belongs to the session that asked for it. Drop it —
          // re-anchor the cache and read as not-found — rather than seeding
          // the new account's map.
          if ((myUid ?? null) !== startedUid) {
            syncCacheScope(auth.currentUser);
            return ok(null);
          }
          // Ownership check: never load or cache another user's order fetched
          // by raw id (order ids are guessable). Mismatch reads as not-found.
          if (!isOrderVisibleTo(data, myUid)) return ok(null);
          const order = orderFromFirestore(id, data);
          orders.set(id, order);
          seedProgression(id, order, data);
        }
      } catch (err: unknown) {
        // Permission/offline failures used to masquerade as not-found with
        // zero telemetry — the UI showed "Order not found" for denied reads.
        const { logger } = await import("@/core/logging/logger");
        logger.warn("orders.getOrder_failed", {
          id,
          message: err instanceof Error ? err.message : String(err),
        });
        return fail(
          "ORDER_READ_FAILED",
          "We couldn't load this order. Please check your connection and try again.",
          true,
        );
      }
    }
    const existing = orders.get(id);
    if (!existing) return ok(null);
    return ok(tickOrder(existing));
  },

  /**
   * Loop: unconditional server refresh for one order (tracking polls).
   * Same ownership/telemetry rules as getOrder; failures keep memory.
   */
  async refreshOrder(id: string): Promise<void> {
    const { auth } = await import("@/core/config/firebase");
    syncCacheScope(auth.currentUser);
    const startedUid = auth.currentUser?.uid ?? null;
    try {
      const { db } = await import("@/core/config/firebase");
      const { doc, getDoc } = await import("firebase/firestore");
      const snap = await getDoc(doc(db, "orders", id));
      if (!snap.exists()) return;
      const data = snap.data() as Record<string, any>;
      const myUid = auth.currentUser?.uid;
      // Late result across an auth change (R03): never land a previous
      // session's fetch into the current account's cache — drop and
      // re-anchor instead.
      if ((myUid ?? null) !== startedUid) {
        syncCacheScope(auth.currentUser);
        return;
      }
      if (!isOrderVisibleTo(data, myUid)) return;
      const order = orderFromFirestore(id, data);
      orders.set(id, order);
      // Server truth just landed: keep the timeline clock in step with it.
      seedProgression(id, order, data);
    } catch (err) {
      // Best-effort: keep memory, but say so — a silent refresh failure
      // leaves tracking showing pre-terminal states forever.
      const { logger } = await import("@/core/logging/logger");
      logger.warn("ordersService.refresh_failed", {
        id,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  },

  /**
   * M8 r2 — fail-closed, owner-scoped fresh read for the receipt.
   *
   * `getOrder` serves the memory map first, so a cash collection that landed
   * after an earlier read is invisible to a receipt printed from that cached
   * order. `refreshOrder` is best-effort and swallows errors, which is unsafe
   * for a document that makes a payment claim. This variant re-reads the doc,
   * keeps the per-account scope guard, and FAILS CLOSED (no order returned)
   * on read error, auth change, missing owner or missing document. Callers
   * must withhold every payment claim when this does not succeed.
   */
  async refreshOrderStrict(id: string): Promise<ApiResult<Order | null>> {
    const cleanId = typeof id === "string" ? id.trim() : "";
    if (!cleanId) return fail("MISSING_CONTEXT", "An order id is required.", false);

    const { auth } = await import("@/core/config/firebase");
    if (typeof auth.authStateReady === "function") {
      await auth.authStateReady().catch(() => undefined);
    }
    syncCacheScope(auth.currentUser);
    const startedUid = auth.currentUser?.uid ?? null;
    if (!startedUid) {
      return fail("MISSING_AUTH", "Please sign in to view this receipt.", false);
    }

    let data: Record<string, any>;
    try {
      const { db } = await import("@/core/config/firebase");
      // M8 r3: getDoc can serve the LOCAL CACHE when offline, which would let
      // a stale cached collection/capture decide a payment claim. A receipt
      // refresh must come from the server or fail closed.
      const { doc, getDocFromServer } = await import("firebase/firestore");
      const snap = await getDocFromServer(doc(db, "orders", cleanId));
      if (!snap.exists()) return ok(null);
      // A snapshot with pending local writes is not server truth: it can carry
      // optimistic money the server has not committed. Fail closed.
      if ((snap as any)?.metadata?.hasPendingWrites === true) {
        return fail(
          "ORDER_READ_NOT_SERVER",
          "This order still has unsaved changes. Please retry.",
          true,
        );
      }
      data = snap.data() as Record<string, any>;
    } catch (err) {
      const { logger } = await import("@/core/logging/logger");
      logger.warn("ordersService.receipt_refresh_failed", {
        id: cleanId,
        message: err instanceof Error ? err.message : String(err),
      });
      return fail("ORDER_READ_FAILED", "We couldn't refresh this order. Please try again.", true);
    }

    if ((auth.currentUser?.uid ?? null) !== startedUid) {
      syncCacheScope(auth.currentUser);
      return fail("AUTH_CHANGED", "Your session changed. Please check your orders.", true);
    }
    if (!isOrderVisibleTo(data, startedUid)) return ok(null);

    const order = orderFromFirestore(cleanId, data);
    orders.set(cleanId, order);
    seedProgression(cleanId, order, data);
    return ok(order);
  },

  async getTracking(id: string): Promise<ApiResult<OrderTrackingSnapshot | null>> {
    // Loop: refresh from the server on every poll - memory holds pre-terminal
    // estimates (timer-completion was removed), so without this a delivered
    // order would show pre-terminal forever.
    //
    // STRICT read: the old best-effort `refreshOrder` swallowed every failure
    // and `getDoc` serves the LOCAL CACHE offline, so a failed poll produced a
    // "successful" snapshot with the old stage/ETA and removed the offline
    // banner. A failure is now part of the snapshot (`refreshFailed`).
    const refresh = await this.refreshOrderStrict(id).catch((err) =>
      fail(
        "TRACKING_REFRESH_FAILED",
        err instanceof Error ? err.message : "Tracking refresh failed.",
        true,
      ),
    );
    const refreshFailed = !refresh.success;
    // A confirmed server miss/revocation must evict any stale cached copy
    // instead of returning it as a fresh tracking snapshot.
    if (refresh.success && refresh.data === null) {
      orders.delete(id);
      return ok(null);
    }
    if (!orders.has(id)) {
      const loaded = await this.getOrder(id); // load to memory if exists in FS
      // A read failure (network/permission) is NOT "order not found":
      // propagate it as a retryable error instead of falling through to
      // ok(null), which the route renders as "Order not found".
      if (!loaded.success) return loaded;
    }
    const existing = orders.get(id);
    // An offline/read failure with no cached copy is NOT "order not found":
    // propagate the refresh failure so the route offers a retry.
    if (!existing) {
      if (!refresh.success) return refresh;
      return ok(null);
    }
    const order = existing;
    // A cached legacy/malformed doc can carry a null/missing (or flat-string)
    // status. Dereferencing `.code`/`.terminal` would throw on a tracking
    // deep link; fall back to the honest unknown meta instead.
    const cachedStatus: unknown = (order as { status?: unknown }).status;
    const statusMeta: OrderStatusMeta =
      cachedStatus !== null &&
      typeof cachedStatus === "object" &&
      typeof (cachedStatus as { code?: unknown }).code === "string" &&
      ((cachedStatus as { code: string }).code as string).trim()
        ? order.status
        : typeof cachedStatus === "string" && cachedStatus.trim()
          ? resolveStatus(cachedStatus.trim().toUpperCase() as OrderStatusCode)
          : resolveStatus("UNKNOWN" as OrderStatusCode);
    const times = progression.get(id) ?? {};
    const steps = buildTimeline(order.fulfillment, statusMeta.code, times);
    // Tracking already refreshes on the live subscription/poll. Publish only
    // explicit eligibility fields so payment/refund/consumption changes reach
    // the route even when the stage stays unchanged. Never spread the raw doc:
    // historical docs can carry deliveryOtp plaintext/hash. This is DISPLAY
    // normalization only; the owner endpoint independently proves capture.
    const normalizePayment = (value: unknown): string => {
      const status = typeof value === "string" ? value.trim().toLowerCase() : "";
      return status === "completed" || status === "captured" ? "paid" : status;
    };
    const nestedPayment = normalizePayment(order.payment?.status);
    const topPayment = normalizePayment(
      (order as Order & { paymentStatus?: unknown }).paymentStatus,
    );
    // Top-level `paymentStatus` is the server's captured truth and outranks
    // the client-writable nested `payment.status` literal: a nested "paid"
    // must never upgrade a server "failed" (or any other non-paid server
    // marker) to paid on screen, and a server paid marker must not be
    // downgraded by a disagreeing nested field. Refund stays first (the
    // safe direction — it never claims paid); unknown server markers read
    // as "pending", never paid.
    const displayPayment = [nestedPayment, topPayment].includes("refunded")
      ? "refunded"
      : topPayment === "paid"
        ? "paid"
        : topPayment === "failed"
          ? "failed"
          : topPayment === "pay_at_store"
            ? "PAY_AT_STORE"
            : topPayment === "cash_pending"
              ? "CASH_PENDING"
              : topPayment
                ? "pending"
                : nestedPayment === "paid"
                  ? "paid"
                  : order.payment?.status;
    // Raw Firestore data may carry a Timestamp object or a garbage string;
    // only a parseable ISO string yields a finite ETA, never NaN.
    const estimatedMs =
      typeof order.estimatedAt === "string" ? Date.parse(order.estimatedAt) : Number.NaN;
    const etaMinutes = Number.isFinite(estimatedMs)
      ? Math.max(0, Math.round((estimatedMs - Date.now()) / 60_000))
      : undefined;
    return ok({
      orderId: id,
      status: statusMeta,
      order: {
        id,
        fulfillment: order.fulfillment,
        payment: {
          method: order.payment?.method ?? "unknown",
          label: order.payment?.label ?? "Payment",
          status: displayPayment,
          transactionId: order.payment?.transactionId,
          paidAt: order.payment?.paidAt,
          refundStatus: order.payment?.refundStatus,
          // Receipt evidence: the tracking merge must not drop the server's
          // captured amount (the receipt proves "paid" from it).
          ...(typeof (order.payment as { capturedAmountPaise?: unknown })?.capturedAmountPaise ===
          "number"
            ? {
                capturedAmountPaise: (order.payment as { capturedAmountPaise?: number })
                  .capturedAmountPaise,
              }
            : {}),
        },
        reconciliation: order.reconciliation,
        deliveryOtpConsumedAt: order.deliveryOtpConsumedAt,
        deliveryOtpVersion: (order as any).deliveryOtpVersion ?? null,
        refundStatus: order.refundStatus,
        refundActiveClaim: order.refundActiveClaim,
        refundClaimedAt: order.refundClaimedAt,
        // Courier-lifecycle stops the owner endpoint also enforces. Projected so
        // the card hides immediately on cancellation/delivery, not on next reload.
        deliveryStatus: (order as any).deliveryStatus ?? null,
        deliveredAt: (order as any).deliveredAt ?? null,
        cancelledAt: (order as any).cancelledAt ?? null,
        cancellationStatus: (order as any).cancellationStatus ?? null,
        // Live courier/ETA/rebook state — keeps /orders/$orderId/track live
        // across dispatch, in_transit, in-house assignment, rebook & ETA shifts.
        ...(projectTrackingDelivery((order as any).delivery)
          ? { delivery: projectTrackingDelivery((order as any).delivery) }
          : {}),
        ...(order.deliveryPartner ? { deliveryPartner: order.deliveryPartner } : {}),
        ...(typeof (order as any).riderName === "string" && (order as any).riderName.trim()
          ? { riderName: (order as any).riderName }
          : {}),
        ...(typeof (order as any).riderPhone === "string" && (order as any).riderPhone.trim()
          ? { riderPhone: (order as any).riderPhone }
          : {}),
        ...(typeof (order as any).needsRebook === "boolean"
          ? { needsRebook: (order as any).needsRebook }
          : {}),
        ...(typeof order.estimatedAt === "string" && order.estimatedAt
          ? { estimatedAt: order.estimatedAt }
          : {}),
      },
      steps,
      etaMinutes: statusMeta.terminal ? 0 : etaMinutes,
      deliveryPartner: order.deliveryPartner,
      tableNumber: order.tableNumber,
      refreshedAt: new Date().toISOString(),
      ...(refreshFailed ? { refreshFailed: true } : {}),
    });
  },

  /**
   * Persist the WhatsApp order-alert opt-in — SERVER-FIRST
   * (POST /orders/whatsappOptIn).
   *
   * The sender gate (`hasWhatsappConsent` / `checkWhatsappConsent`) requires
   * BOTH `whatsappOptIn === true` AND a SERVER-written `whatsappOptInAt`
   * stamp, plus a non-withdrawn account `consent_state` row. A direct client
   * `setDoc({ whatsappOptIn })` left the order unstamped and therefore never
   * effective. Success is reported ONLY on a real 200 from the server route;
   * failures NEVER fall back to an unstamped client write, so the caller keeps
   * the prior toggle state and never toasts a false success.
   */
  async setWhatsappOptIn(id: string, optIn: boolean): Promise<ApiResult<Order>> {
    const cleanId = typeof id === "string" ? id.trim() : "";
    const msg = "We couldn't save your WhatsApp preference. Please try again.";
    if (!cleanId || typeof optIn !== "boolean") {
      return fail("INVALID_WHATSAPP_OPT_IN", msg, false);
    }
    const { auth } = await import("@/core/config/firebase");
    // Per-account cache (R03): re-anchor before the read below.
    syncCacheScope(auth.currentUser);
    const startedUid = auth.currentUser?.uid ?? null;
    let existing = orders.get(cleanId);
    if (!existing) {
      const loaded = await this.getOrder(cleanId);
      if (!loaded.success) return loaded;
      if (!loaded.data) return fail("NOT_FOUND", "Order not found.");
      existing = loaded.data;
    }
    let base: string;
    try {
      base = (await import("@/core/config/functionsBase")).defaultFunctionsBase();
    } catch {
      return fail("WHATSAPP_NOT_CONFIGURED", msg, false);
    }
    // Lazy chunk: the network call + error mapping never ride the boot path.
    // Auth + App Check: `authSetup` injects the Firebase ID token and
    // X-Firebase-AppCheck on httpClient calls to the Functions origin.
    const { requestWhatsappOptIn } = await import("./whatsappOptInRequest");
    const posted = await requestWhatsappOptIn(base, cleanId, optIn);
    if (!posted.success) return posted;
    // The write landed, but if the account changed mid-flight the result
    // must not be committed into (or toasted to) the new session (R03).
    if ((auth.currentUser?.uid ?? null) !== startedUid) {
      syncCacheScope(auth.currentUser);
      return fail(
        "AUTH_CHANGED",
        "Your session changed before we could confirm that. Please try again.",
        true,
      );
    }
    const updated: Order = { ...existing, whatsappOptIn: optIn };
    orders.set(cleanId, updated);
    return ok(updated);
  },

  /**
   * C02 — server-truth payment-failure observation (read-only, zero writes).
   *
   * The previous body read the order from the memory/`getOrder` cache and
   * merge-wrote `{payment, updatedAt}`. `firestore.rules` lets a customer
   * update ONLY `{status,completedAt,updatedAt}` (cancel) or
   * `{whatsappOptIn,updatedAt}` — a `{payment,…}` write matches neither lane
   * and is DENIED — yet the catch arm still flipped the LOCAL cache to
   * failed. Combined with an unproven failure signal, a captured order could
   * render locally as failed and invite re-pay (double-charge path).
   *
   * This method therefore NEVER writes. It:
   *  1. pins ONE authenticated uid at entry and re-checks it after the
   *     read (R03 scope guard — same pattern as `finalizePaidOrder`);
   *  2. reads `orders/{id}` FRESH from the server — never the session cache;
   *  3. requires the doc's identity fields to be bound to that uid;
   *  4. REFUSES any downgrade of paid-path state — server `completed` /
   *     `captured` markers (top-level or nested), a recorded
   *     `capturedAmountPaise`, an `awaiting_capture` park, a CONFIRMED or
   *     later status rank, or any terminal/settled state — with a typed
   *     refusal (`ORDER_ALREADY_PAID` / `ORDER_TERMINAL`), no write and no
   *     cache mutation;
   *  5. rehydrates the per-account cache ONLY when the server itself says
   *     failed (`paymentStatus` / `payment.status == "failed"`, the exact
   *     markers the server's `payment.failed` webhook writes) and returns
   *     that observation as ok — still with zero writes;
   *  6. answers a server-pending doc with an honest typed refusal
   *     (`PAYMENT_STILL_PENDING`, retryable) — the caller's sync-pending
   *     reconciliation branch (support CTA, no cart clear, "do not pay
   *     again") is the correct sink, not a client-minted failed state.
   *
   * No branch calls `setDoc`/`updateDoc`, mints state, trusts a client
   * value, or invents an OTP/ownership channel.
   */
  async markPaymentFailed(id: string): Promise<ApiResult<Order>> {
    const cleanId = typeof id === "string" ? id.trim() : "";
    if (!cleanId) {
      return fail("MISSING_CONTEXT", "An order id is required to check its payment state.", false);
    }
    const { auth, db } = await import("@/core/config/firebase");
    const startedUser = auth.currentUser;
    // Fail closed for guests: a failure observation must be bound to a
    // signed-in owner (guest checkout is not supported — product decision
    // 2026-09-23).
    if (!startedUser) {
      return fail("MISSING_AUTH", "Please sign in to check this order's payment.", false);
    }
    const startedUid = startedUser.uid;
    // Drop any other account's caches BEFORE reading (R03).
    syncCacheScope(startedUser);

    // Server read — the ONLY payment proof this method accepts. `getDoc` can
    // be served from the on-device cache while offline; a cached "paid" (or
    // stale "pending") document must never decide this claim.
    let data: Record<string, any>;
    try {
      const { doc, getDocFromServer } = await import("firebase/firestore");
      const snap = await getDocFromServer(doc(db, "orders", cleanId));
      if (!snap.exists()) {
        return fail(
          "NOT_FOUND",
          "We couldn't find this order on the server. Please check your order history.",
          false,
        );
      }
      data = snap.data() as Record<string, any>;
    } catch (err) {
      // A read failure proves nothing. Never fall back to the session
      // cache and never mint a failed state — the caller surfaces the
      // honest "payment received, sync pending" state instead.
      const { logger } = await import("@/core/logging/logger");
      logger.warn("ordersService.mark_payment_failed_read_failed", {
        id: cleanId,
        message: err instanceof Error ? err.message : String(err),
      });
      return fail(
        "SERVER_READ_FAILED",
        "We couldn't check this order with the server yet. Please wait a moment and try again — do not pay again.",
        true,
      );
    }

    // Scope/async guard (R03): this read belongs to the session that asked
    // for it. A uid switch mid-flight must never hydrate the NEW
    // account's cache with this document.
    if ((auth.currentUser?.uid ?? null) !== startedUid) {
      syncCacheScope(auth.currentUser);
      return fail(
        "AUTH_CHANGED",
        "Your session changed while checking the failed payment. Please reopen the order.",
        true,
      );
    }

    // Owner binding: the CANONICAL owner must be the caller. `customerId`
    // owns the doc; `userId` is a legacy fallback only while customerId is
    // absent/empty (firestore.rules orderBelongsToCaller), so a disagreeing
    // alias never owns it. No identity fields at all → shape flag; a foreign
    // owner → NOT_OWNER.
    const ownerUid = canonicalOwnerUid(data);
    if (!ownerUid) {
      return fail(
        "SERVER_DOC_SHAPE_INVALID",
        "The server's order record is missing its owner — payment cannot be checked from the client.",
        false,
      );
    }
    if (ownerUid !== startedUid) {
      return fail(
        "NOT_OWNER",
        "This order belongs to a different account. Please check your order history.",
        false,
      );
    }

    // Paid-path downgrade guard: money moved (or is held for capture) → the
    // client must never observe "failed". No write, no cache mutation.
    const norm = (v: unknown): string | undefined =>
      typeof v === "string" && v.trim() ? v.trim().toLowerCase() : undefined;
    const paymentBlock =
      data.payment !== null && typeof data.payment === "object" && !Array.isArray(data.payment)
        ? (data.payment as Record<string, any>)
        : undefined;
    const topNorm = norm(data.paymentStatus);
    const nestedNorm = paymentBlock ? norm(paymentBlock.status) : undefined;
    const dottedNorm = norm(data["payment.status"]);
    const isPaidMarker = (v: string | undefined): boolean => v === "completed" || v === "captured";
    const capturedRaw = paymentBlock?.capturedAmountPaise ?? data["payment.capturedAmountPaise"];
    const capturedMoneyMoved =
      typeof capturedRaw === "number" && Number.isFinite(capturedRaw) && capturedRaw > 0;
    if (
      isPaidMarker(topNorm) ||
      isPaidMarker(nestedNorm) ||
      isPaidMarker(dottedNorm) ||
      capturedMoneyMoved
    ) {
      return fail(
        "ORDER_ALREADY_PAID",
        "The server shows this order as paid — it cannot be marked failed. Please check your order history — do not pay again.",
        false,
      );
    }
    if (
      topNorm === "awaiting_capture" ||
      nestedNorm === "awaiting_capture" ||
      dottedNorm === "awaiting_capture"
    ) {
      return fail(
        "ORDER_ALREADY_PAID",
        "The server is still holding this payment for capture — it cannot be marked failed. Please wait a moment and check your order history — do not pay again.",
        false,
      );
    }

    // Status-rank / terminal guard (CONFIRMATION_RANK): PLACED is the only
    // pre-confirmation state a failed payment may be observed against.
    // CONFIRMED and everything the kitchen/partner writes after it are
    // paid-path states the server owns — refusing replaces the old rank
    // table's unused intent with an enforced gate.
    const statusCodeRaw = typeof data.status === "string" ? data.status : data?.status?.code;
    const statusCode = typeof statusCodeRaw === "string" ? statusCodeRaw.trim().toUpperCase() : "";
    if (!statusCode) {
      return fail(
        "SERVER_DOC_SHAPE_INVALID",
        "The server's order record has no readable status — payment cannot be checked from the client.",
        false,
      );
    }
    const statusMeta = resolveStatus(statusCode as OrderStatusCode);
    const serverTerminalFlag = data?.status?.terminal === true || data.terminal === true;
    const settledOff =
      statusCode === "CANCELLED" || statusCode === "REFUNDED" || statusCode === "FAILED";
    const rank = CONFIRMATION_RANK[statusCode];
    if (
      statusMeta.terminal ||
      serverTerminalFlag ||
      settledOff ||
      (rank !== undefined && rank >= 1)
    ) {
      const label = statusMeta.label.toLowerCase();
      return fail(
        "ORDER_TERMINAL",
        settledOff || statusMeta.kind === "cancelled" || statusMeta.kind === "failed"
          ? `This order was ${label} on the server — it cannot be marked failed.`
          : `This order is already ${label} on the server — it cannot be marked failed.`,
        false,
      );
    }

    // Fresh server failed → rehydrate the per-account cache from that
    // observation ONLY (zero writes). This mirrors the exact markers the
    // server's `payment.failed` webhook writes (`paymentStatus: "failed"` +
    // dotted `"payment.status": "failed"`).
    if (topNorm === "failed" || nestedNorm === "failed" || dottedNorm === "failed") {
      const existing = orders.get(cleanId);
      if (existing) {
        // No awaits since the scope check above — this commit belongs to
        // the pinned session.
        const updated: Order = {
          ...existing,
          payment: { ...existing.payment, status: "failed", paidAt: undefined },
        };
        const safeUpdated = sanitizeOrderSecrets(updated);
        orders.set(cleanId, safeUpdated);
        return ok(safeUpdated);
      }
      // No session-cache entry: hydrate a canonical failed record from the
      // server document itself rather than inventing one.
      const placedAt = asIso(data.placedAt);
      const shapeOk =
        typeof data.fulfillment === "string" &&
        ["delivery", "takeaway", "dinein"].includes(data.fulfillment) &&
        typeof data.store === "object" &&
        data.store !== null &&
        Array.isArray(data.items) &&
        typeof data.totals === "object" &&
        data.totals !== null &&
        !!placedAt;
      if (!shapeOk) {
        return fail(
          "SERVER_DOC_SHAPE_INVALID",
          "The server's order record is missing required fields — its failed state cannot be shown.",
          false,
        );
      }
      const { userId: _ownerLeak, id: _dataId, ...serverOrder } = data;
      const rehydrated: Order = {
        ...(serverOrder as Omit<
          Partial<Order>,
          | "fulfillment"
          | "store"
          | "items"
          | "totals"
          | "id"
          | "shortCode"
          | "status"
          | "payment"
          | "placedAt"
          | "estimatedAt"
          | "completedAt"
        >),
        id: cleanId,
        shortCode:
          typeof data.shortCode === "string" && data.shortCode
            ? data.shortCode
            : shortCode(cleanId),
        status: statusMeta,
        fulfillment: data.fulfillment as Order["fulfillment"],
        store: data.store as Order["store"],
        items: data.items as Order["items"],
        totals: data.totals as Order["totals"],
        placedAt,
        estimatedAt: asIso(data.estimatedAt) ?? undefined,
        completedAt: asIso(data.completedAt) ?? undefined,
        payment: {
          method:
            typeof paymentBlock?.method === "string" &&
            ["online", "cash", "upi", "card", "netbanking", "wallet", "cod"].includes(
              paymentBlock.method,
            )
              ? (paymentBlock.method as Order["payment"]["method"])
              : "unknown",
          label:
            typeof paymentBlock?.label === "string" && paymentBlock.label
              ? paymentBlock.label
              : "Payment",
          status: "failed",
          transactionId:
            typeof paymentBlock?.razorpayPaymentId === "string" &&
            paymentBlock.razorpayPaymentId.trim()
              ? paymentBlock.razorpayPaymentId.trim()
              : undefined,
          paidAt: undefined,
        },
      };
      const safeRehydrated = sanitizeOrderSecrets(rehydrated);
      orders.set(cleanId, safeRehydrated);
      seedProgression(cleanId, safeRehydrated, data);
      return ok(safeRehydrated);
    }

    // Server-pending → honest typed refusal. Nothing was marked failed,
    // nothing was written, the cache is untouched: the caller's
    // sync-pending reconciliation branch (support CTA, no cart clear,
    // "do not pay again") is the correct sink.
    return fail(
      "PAYMENT_STILL_PENDING",
      "The server still shows this order as awaiting payment — nothing was marked failed. Please wait a moment and check your order history — do not pay again.",
      true,
    );
  },

  async cancelOrder(id: string): Promise<ApiResult<Order | null>> {
    await delay(200);
    const { auth } = await import("@/core/config/firebase");
    // Per-account cache (R03): re-anchor before reading the order below.
    syncCacheScope(auth.currentUser);
    const startedUid = auth.currentUser?.uid ?? null;
    const existing = orders.get(id);
    if (!existing) return ok(null);
    // A legacy/malformed cached doc can carry no usable status; resolve it
    // instead of dereferencing `.terminal` on undefined (the server re-checks
    // cancellability anyway, so an unknown non-terminal order proceeds).
    const existingStatus =
      typeof existing.status === "string"
        ? resolveStatus((existing.status as unknown as string).trim().toUpperCase())
        : existing.status;
    if (existingStatus?.terminal) {
      // Already cancelled is the idempotent success case. A delivered/failed
      // order must not be reported as "cancelled with a refund" without any
      // server call.
      if (existingStatus.kind === "cancelled") return ok(existing);
      return fail(
        "ORDER_ALREADY_TERMINAL",
        `This order is already ${existingStatus.label || existingStatus.code}; it can no longer be cancelled. Check the latest status.`,
        false,
      );
    }
    if (!startedUid) {
      return fail("UNAUTHORIZED", "Please sign in again to cancel this order.");
    }
    // F24: cancellation is SERVER-OWNED. A direct Firestore status write bypassed
    // the server's cancellation obligations (a durable rider-cancel intent and
    // the idempotent Grill-Coins restore), and the rules no longer admit one.
    // POST /orders/customerCancel re-checks ownership and the cancellable
    // window inside its own transaction.
    // Auth: `authSetup` injects the Firebase ID token on every `httpClient`
    // request, so no header plumbing is needed here.
    const { defaultFunctionsBase } = await import("@/core/config/functionsBase");
    try {
      // `httpClient` throws a typed error for non-2xx; the server is idempotent
      // (`alreadyCancelled`), so a user retry converges.
      await httpClient.post<unknown>(
        `${defaultFunctionsBase()}/orders/customerCancel`,
        { orderId: id },
        { retry: { attempts: 1, backoffMs: 400 } },
      );
    } catch (err: unknown) {
      const transport = err as {
        status?: number;
        code?: string;
        message?: string;
        response?: {
          data?: {
            code?: string;
            message?: string;
            error?: { code?: string; message?: string } | string;
          };
        };
      } | null;
      const { logger } = await import("@/core/logging/logger");
      logger.warn("ordersService.cancel_server_refused", {
        id,
        status: transport?.status,
        message: err instanceof Error ? err.message : String(err),
      });
      const body = transport?.response?.data;
      const bodyError = body?.error;
      const bodyErrorCode =
        bodyError && typeof bodyError === "object" && typeof bodyError.code === "string"
          ? bodyError.code
          : undefined;
      const serverCode = bodyErrorCode ?? body?.code ?? transport?.code;
      // Server-authored 409 refusal copy: `bumpStatusErrorResponse` answers
      // `{ error: "<sentence>", code }`, and nested `{ error: { message } }` /
      // `{ message }` bodies are also accepted. Never fall back to err.message
      // here — httpClient maps 409 to a NetworkError whose message is "HTTP 409".
      const authoredCandidates: unknown[] = [
        typeof bodyError === "string" ? bodyError : undefined,
        bodyError && typeof bodyError === "object" ? bodyError.message : undefined,
        body?.message,
      ];
      const authoredMessage = authoredCandidates
        .find(
          (value): value is string =>
            typeof value === "string" &&
            value.trim().length > 0 &&
            !/^HTTP\s+\d{3}$/i.test(value.trim()),
        )
        ?.trim();
      // Only a 409 echoes the server's own refusal verbatim: 5xx/transport
      // failures must never leak raw backend internals and stay retryable.
      const fallbackMessage =
        serverCode === "ORDER_NOT_OWNED"
          ? "This order belongs to a different account."
          : serverCode === "ORDER_NOT_CANCELLABLE"
            ? "This order can no longer be cancelled in the app - please contact the store."
            : "We couldn't cancel this order - the store wasn't notified. Please call the store.";
      const message =
        transport?.status === 409 && authoredMessage ? authoredMessage : fallbackMessage;
      const retryable =
        transport?.status === 409
          ? serverCode === "DISPATCH_BOOKING_IN_PROGRESS"
          : transport?.status === undefined || transport.status >= 500;
      return fail(serverCode ?? "CANCEL_REQUEST_FAILED", message, retryable);
    }
    // Only a CONFIRMED server cancel may touch the cache. If the account
    // changed mid-flight the result belongs to the previous session (R03):
    // re-anchor and refuse instead of reporting success to the new account.
    if ((auth.currentUser?.uid ?? null) !== startedUid) {
      syncCacheScope(auth.currentUser);
      return fail(
        "AUTH_CHANGED",
        "Your session changed while cancelling. Please check the order status again.",
        true,
      );
    }
    const cancelled: Order = {
      ...existing,
      status: resolveStatus("CANCELLED"),
      completedAt: new Date().toISOString(),
    };
    orders.set(id, cancelled);
    // Server truth (refund markers, cancellationReason) lands on the next
    // poll; this call is best-effort and never changes the returned result.
    void this.refreshOrder(id);
    return ok(cancelled);
  },

  /**
   * Customer star rating — SERVER-FIRST (POST /orders/rate).
   *
   * The card keeps its on-device copy only as an offline cache: success is
   * reported ONLY on a real 2xx from the server, which re-checks ownership
   * and the rateable window inside its own transaction. `httpClient` throws
   * a typed error for non-2xx; the server is idempotent per account, so a
   * user retry after a transport failure converges instead of duplicating.
   */
  async submitRating(input: {
    orderId: string;
    stars: number;
    tags?: string[];
    comment?: string;
  }): Promise<ApiResult<{ ok: true }>> {
    const orderId = typeof input.orderId === "string" ? input.orderId.trim() : "";
    if (!orderId) {
      return fail("MISSING_CONTEXT", "An order id is required to send your rating.", false);
    }
    if (!Number.isInteger(input.stars) || input.stars < 1 || input.stars > 5) {
      return fail("INVALID_RATING", "Please select a star rating between 1 and 5.", false);
    }
    const payload: { orderId: string; stars: number; tags?: string[]; comment?: string } = {
      orderId,
      stars: input.stars,
    };
    if (input.tags !== undefined) payload.tags = input.tags;
    if (typeof input.comment === "string" && input.comment.trim()) {
      payload.comment = input.comment.trim();
    }
    let base: string;
    try {
      const { defaultFunctionsBase } = await import("@/core/config/functionsBase");
      base = defaultFunctionsBase();
    } catch {
      return fail(
        "RATING_NOT_CONFIGURED",
        "Ratings are not available in this build. Please try again later.",
        false,
      );
    }
    // Auth: `authSetup` injects the Firebase ID token on every `httpClient`
    // request, so no header plumbing is needed here.
    try {
      await httpClient.post<unknown>(`${base}/orders/rate`, payload, {
        retry: { attempts: 1, backoffMs: 400 },
      });
      return ok({ ok: true as const });
    } catch (err: unknown) {
      const transport = err as {
        status?: number;
        code?: string;
        response?: { data?: { code?: string; error?: { code?: string } } };
      } | null;
      const { logger } = await import("@/core/logging/logger");
      logger.warn("ordersService.rating_server_refused", {
        id: orderId,
        status: transport?.status,
        message: err instanceof Error ? err.message : String(err),
      });
      const serverCode =
        transport?.response?.data?.error?.code ??
        transport?.response?.data?.code ??
        transport?.code;
      if (transport?.status === 409) {
        return fail(serverCode ?? "ALREADY_RATED", "This order was already rated.", false);
      }
      if (transport?.status === 404) {
        return fail(
          serverCode ?? "NOT_FOUND",
          "We couldn't find this order on the server. Please check your order history.",
          false,
        );
      }
      if (transport?.status === 403) {
        return fail(
          serverCode ?? "NOT_OWNER",
          "This order belongs to a different account, so it can't be rated here.",
          false,
        );
      }
      // The server's own refusal copy is deliberately NOT echoed: an
      // unexpected 5xx or a transport failure must read as a retryable
      // failure the customer can act on, never as success.
      return fail(
        serverCode ?? "RATING_REQUEST_FAILED",
        "We couldn't send your rating. Please check your connection and try again.",
        transport?.status === undefined || transport.status >= 500,
      );
    }
  },

  // -- Utilities --------------------------------------------------------
  _debug: {
    resolveStatus,
    normalizeStatusCode,
    normalizeCodeForFulfillment,
    nextStatusCode,
    buildTimeline,
    timelineRecipes: TIMELINE_RECIPES,
    catalog: STATUS_CATALOG,
  },
};
