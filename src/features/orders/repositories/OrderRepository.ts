/**
 * OrderRepository — sole entry point for the UI to read or mutate
 * order state. Wraps `ordersService`, which is live against Firestore
 * (plus the Petpooja KOT gateway) — not a mock awaiting a swap.
 *
 * The tracking surface (`subscribeTracking`) is polling-based today but
 * exposes the exact shape a WebSocket / push-notification adapter will
 * fill later:
 *
 *   ws://…/v1/orders/:id/track       → subscribeTracking (updates$)
 *   POST /v1/notifications/register   → future push token registration
 *
 * Screens never manage timers themselves — they call `subscribeTracking`
 * and receive a `stop()` on unmount.
 */
import { ok, fail, type ApiResult } from "@/core/network/http";
import { logger } from "@/core/logging/logger";
import { ordersService, resolveStatus } from "@/features/orders/services/ordersService";
import {
  createCashOrderOnServer,
  type CashOrderRequest,
} from "@/features/payments/services/cashOrderService";
import { cashPriceChangedPaise } from "@/features/payments/services/cashCheckoutDecision";
import {
  basketHashOf,
  canRetireUnconfirmedForNewBasket,
  cashAttemptMatchesBasket,
  claimPendingCashOrderUnlocked,
  completeCashSubmit,
  ownsAttempt,
  type PendingCashOrder,
  clearConfirmedCashReceiptAtomic,
  clearConfirmedCashReceiptUnlocked,
  clearPendingCashOrder,
  clearUnreadablePendingCashOrder,
  peekConfirmedCashOrderId,
  peekPendingCashOrder,
  prepareCashSend,
  readPendingCashOrder,
  withCashLock,
} from "@/features/payments/services/pendingCashOrder";
import {
  markCashBasketPlaced,
  readCashBasketMarker,
} from "@/features/payments/services/cashBasketMarker";
import {
  createOnlineDraftOnServer,
  retireOnlineDraftOnServer,
  type OnlineDraftReceipt,
  type OnlineDraftRequest,
} from "@/features/payments/services/onlineDraftService";
import {
  claimPendingOnlineDraft,
  minimalOnlineDraftRequest,
  sameOnlineDraftContext,
  ownsOnlineDraftAttempt,
  type PendingOnlineDraft,
  clearPendingOnlineDraft,
  clearUnreadablePendingOnlineDraft,
  pendingOnlineDraftId,
  readPendingOnlineDraft,
} from "@/features/payments/services/pendingOnlineDraft";
import { generateSecureId } from "@/shared/utils/cryptoUtils";
import { buildTrackUrl } from "@/features/orders/utils/trackUrl";
import { useOrdersStore, selectAllOrders } from "@/features/orders/state/ordersStore";
import { cartRepository } from "@/features/cart/repositories/CartRepository";
import { useCartStore } from "@/features/cart/state/cartStore";
import { useStoreSelection } from "@/features/stores/state/storeStore";
import { selectSelectedAddress, useAddressStore } from "@/features/addresses";
import { useCheckoutStore } from "@/features/checkout/state/checkoutStore";
import {
  captureCompletionScope,
  setCashSubmissionScope,
} from "@/features/checkout/state/checkoutCompletionScope";
import { usePaymentStore } from "@/features/payments/state/paymentStore";
import { currentScopedUid } from "@/features/auth/utils/scopedPersistence";
import type {
  Order,
  OrderListQuery,
  OrderListResult,
  OrderTrackingSnapshot,
} from "@/features/orders/models";
import { checkMinimumOrder, minOrderShortfallMessage } from "@/shared/pricing/pricingEngine";
import { outletConfigService } from "@/features/stores/services/outletConfigService";
import {
  branchIdForQuotedFees,
  isCheckoutFeesUsable,
} from "@/features/checkout/state/checkoutFeesTypes";

/**
 * Server contract (cashOrderService TERMINAL_REFUSALS): these codes are
 * VERIFIED no-writes. `retryable:false` by itself is not proof — an obscure or
 * earlier outcome-unknown response must stay recoverable.
 */
const VERIFIED_CASH_NO_WRITE = new Set([
  "COD_UNAVAILABLE",
  "COD_LIMIT_EXCEEDED",
  // Same server function as the two above, same position in the transaction:
  // thrown before the first tx.set/tx.create, so it is a proven no-write.
  "COURIER_COD_DISABLED",
  "ITEM_UNAVAILABLE",
  "ITEM_PRICE_UNVERIFIED",
  "PRODUCT_UNSUPPORTED",
  "STORE_NOT_LINKED",
  "STORE_CLOSED",
  "DELIVERY_QUOTE_REQUIRED",
  "DELIVERY_QUOTE_EXPIRED",
  "DELIVERY_QUOTE_UNSUPPORTED",
  "ORDER_NOT_OWNED",
  "BRANCH_REQUIRED",
  "INVALID_INPUT",
]);

// -- Tracking subscription contract ----------------------------------

export interface TrackingSubscription {
  /** Cancel the subscription. Idempotent. */
  stop: () => void;
  /** Force an immediate refresh outside the polling cadence. */
  refresh: () => Promise<void>;
}

export type TrackingListener = (snapshot: OrderTrackingSnapshot) => void;
export type TrackingErrorListener = (error: { code: string; message: string }) => void;

interface SubscribeOptions {
  intervalMs?: number;
  onError?: TrackingErrorListener;
}

/** Keep the validated, minimal line identity; overlay only transient text. */
function withCookingNotes<T>(items: T[], lineNotes: ReadonlyArray<string | undefined>) {
  return items.map((item, index) => {
    const notes = lineNotes[index];
    return notes ? { ...item, notes } : item;
  });
}

/** Mirrors server paymentGate.ts `PAYMENT_ATTEMPT_MARKER_TTL_MS`. */
const LOCAL_DRAFT_VERIFY_MARKER_TTL_MS = 10 * 60_000;
const DRAFT_MONEY_MOVED_OR_HELD = new Set([
  "paid",
  "completed",
  "captured",
  "authorized",
  "awaiting_capture",
  "authorized_pending_capture",
  "processing",
  "refunded",
  "partially_refunded",
]);
const DRAFT_UNPAID_ONLY = new Set(["pending", "failed", "created", "initiated"]);

function lowerDraftField(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function hasLiveDraftVerifyMarker(order: Record<string, any>, nowMs = Date.now()): boolean {
  const attempt = order.paymentAttempt;
  if (!attempt || typeof attempt !== "object" || Array.isArray(attempt)) return false;
  if (lowerDraftField((attempt as Record<string, unknown>).status) !== "verifying") return false;
  const startedAt = Number((attempt as Record<string, unknown>).startedAt);
  if (!Number.isFinite(startedAt) || startedAt <= 0) return true; // unreadable stamp: stay fail-closed
  const ageMs = nowMs - startedAt;
  return ageMs >= 0 && ageMs < LOCAL_DRAFT_VERIFY_MARKER_TTL_MS;
}

/**
 * Server-truth proof that an order has NO payment in flight, so its local
 * `pendingOnlineDraft` pointer is stale and safe to drop:
 *  - proven uncaptured (pending/failed or terminal CANCELLED/EXPIRED/FAILED/
 *    REFUNDED, with no money-moved status, gateway payment id, captured amount,
 *    capture channel, reconciliation/late-capture marker or live verify); OR
 *  - already settled/paid on the server (no payment left in progress).
 * Anything ambiguous (read failure handled by caller, unknown status, live
 * verifying marker, reconciliation park) returns false — never drop blind.
 */
function isServerOrderProvenNotPaying(order: Record<string, any> | null | undefined): boolean {
  if (!order || typeof order !== "object") return false;
  if (hasLiveDraftVerifyMarker(order)) return false;
  const payment =
    order.payment && typeof order.payment === "object" && !Array.isArray(order.payment)
      ? (order.payment as Record<string, any>)
      : {};
  const topStatus = lowerDraftField(order.paymentStatus ?? order["payment.status"]);
  if (["completed", "captured", "paid"].includes(topStatus)) return true;

  const statuses = [payment.status, order["payment.status"], order.paymentStatus]
    .map(lowerDraftField)
    .filter(Boolean);
  if (statuses.some((s) => DRAFT_MONEY_MOVED_OR_HELD.has(s))) return false;
  if (statuses.some((s) => !DRAFT_UNPAID_ONLY.has(s))) return false;
  const paymentIds = [
    payment.transactionId,
    payment.razorpayPaymentId,
    payment.paymentId,
    payment.gatewayPaymentId,
    order["payment.transactionId"],
    order["payment.razorpayPaymentId"],
    order["payment.paymentId"],
    order.transactionId,
    order.razorpayPaymentId,
    order.paymentId,
  ];
  if (paymentIds.some((id) => typeof id === "string" && id.trim() !== "")) return false;
  const positiveAmount = (value: unknown): boolean =>
    (typeof value === "number" || (typeof value === "string" && value.trim() !== "")) &&
    Number.isFinite(Number(value)) &&
    Number(value) > 0;
  if (
    [
      payment.capturedAmountPaise,
      order["payment.capturedAmountPaise"],
      order.capturedAmountPaise,
    ].some(positiveAmount)
  ) {
    return false;
  }
  if (lowerDraftField(order.paymentChannel) === "razorpay") return false;
  if (order.reconciliation !== null && order.reconciliation !== undefined) return false;
  if (order["reconciliation.state"] !== null && order["reconciliation.state"] !== undefined)
    return false;
  if (order.paymentLateCapture || order.unpaidExpiryBlockedCapture) return false;
  if (statuses.includes("failed")) return true;

  const rawStatus = order.status as unknown;
  const meta =
    rawStatus && typeof rawStatus === "object" && !Array.isArray(rawStatus)
      ? (rawStatus as Record<string, unknown>)
      : null;
  const code = String((typeof rawStatus === "string" ? rawStatus : meta?.code) ?? "")
    .trim()
    .toUpperCase();
  const kind = lowerDraftField(meta?.kind);
  return (
    ["CANCELLED", "CANCELED", "EXPIRED"].includes(code) ||
    kind === "cancelled" ||
    (meta?.terminal === true && ["FAILED", "REFUNDED"].includes(code))
  );
}

export class OrderRepository {
  readonly name = "OrderRepository";
  private cashNotes?: {
    attemptId: string;
    uid: string;
    fields: Pick<CashOrderRequest, "notes" | "fulfillmentInstructions">;
    lineNotes: Array<string | undefined>;
  };

  constructor(private readonly service = ordersService) {}

  // -- History ---------------------------------------------------------

  async listOrders(query: OrderListQuery = {}): Promise<ApiResult<OrderListResult>> {
    const res = await this.service.listOrders(query);
    if (res.success && res.data.items.length === 0) {
      // A successful empty page for a search is a legitimate "no matches"
      // answer from the full server history — never resurrect cached rows
      // the server just ruled out.
      if (query.search?.trim()) return res;
      const localOrders = selectAllOrders(useOrdersStore.getState());
      if (localOrders.length > 0) {
        let filtered = localOrders;
        if (query.bucket) {
          filtered = filtered.filter((o: Order) => {
            // Persisted rows can predate the hydration boundary: resolve the
            // status instead of dereferencing a possibly-absent meta.
            const kind =
              typeof o.status === "string"
                ? resolveStatus((o.status as unknown as string).trim().toUpperCase()).kind
                : (o.status?.kind ?? "unknown");
            if (query.bucket === "ongoing")
              return kind === "upcoming" || kind === "in_progress" || kind === "unknown";
            if (query.bucket === "cancelled") return kind === "cancelled" || kind === "failed";
            return kind === "completed";
          });
        }
        // The server read SUCCEEDED and returned an empty page; the selected
        // bucket simply has no matches. Resurrecting cached rows would make
        // the screen claim a refresh failed when it did not.
        if (filtered.length === 0) return res;
        const sort = query.sort ?? "recent";
        filtered = [...filtered].sort((a, b) => {
          if (sort === "recent") return +new Date(b.placedAt) - +new Date(a.placedAt);
          if (sort === "oldest") return +new Date(a.placedAt) - +new Date(b.placedAt);
          if (sort === "amount_high")
            return (b.totals?.grandTotal ?? 0) - (a.totals?.grandTotal ?? 0);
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
          degraded: true,
        });
      }
    }
    return res;
  }

  async getOrder(id: string): Promise<ApiResult<Order | null>> {
    // Observation must not prune or migrate storage; receipt cleanup is an
    // exact compare-and-clear under the account lock AFTER the read settles.
    const pending = typeof window === "undefined" ? null : peekPendingCashOrder();
    const res = await this.service.getOrder(id);
    if (res.success && res.data && res.data.id === id) {
      if (pending?.confirmed && pending.orderId === id) {
        const uid = currentScopedUid();
        if (uid)
          void clearConfirmedCashReceiptAtomic(
            uid,
            pending.attemptId,
            id,
            pending.generation ?? 0,
          ).catch(() => undefined);
      }
      useOrdersStore.getState().upsert(res.data);
    }
    return res;
  }

  /**
   * M8 r2 — owner-scoped fresh read for the downloaded receipt.
   *
   * The plain `getOrder` serves the session cache first, so a cash collection
   * stamped after an earlier read would never reach a receipt printed from
   * that cached order. This re-reads the server doc under the current uid and
   * returns null on any failure (read error, auth change, not found, not
   * owner). The caller MUST withhold every payment claim on null — a cached
   * copy is not proof of the current payment state.
   */
  async getOrderForReceipt(order: Order): Promise<Order | null> {
    const res = await this.service.refreshOrderStrict(order.id);
    if (!res.success || !res.data) return null;
    useOrdersStore.getState().upsert(res.data);
    return res.data;
  }

  /**
   * SERVER-fresh order read for MONEY decisions (do-not-pay guards, recovery
   * rechecks). `getOrder` serves the session cache first and falls back to
   * `getDoc`, which Firestore serves from the LOCAL CACHE offline - so a stale
   * "failed/uncaptured" document could release a guard while a capture was
   * still in flight. A failure here is NOT "no money moved": the caller must
   * keep its guard.
   */
  async getOrderFresh(id: string): Promise<ApiResult<Order | null>> {
    const res = await this.service.refreshOrderStrict(id);
    if (res.success && res.data) useOrdersStore.getState().upsert(res.data);
    return res;
  }

  // -- Create ----------------------------------------------------------

  /**
   * Basket identity of the LIVE checkout (what is being ordered, and where it
   * goes), or null when there is no basket to bind to. Money is excluded, so
   * an accepted server total never looks like a new basket.
   */
  currentBasketHash(): string | null {
    const cart = useCartStore.getState();
    const sel = useStoreSelection.getState();
    const checkout = useCheckoutStore.getState();
    const address = selectSelectedAddress(useAddressStore.getState());
    if (!sel.activeStore || !sel.fulfillment || cart.lines.length === 0) return null;
    // No branchId here — on purpose, matching `basketHashOf` (see its doc):
    // a bound READY quote would contribute its branch, but with no bound
    // quote `createCashOrderLocked` resolves the branch asynchronously from
    // checkout-config, which this synchronous live hash cannot reproduce.
    // Including the branch only when bound made the live hash permanently
    // differ from the stored hash (resolved branch) for the same basket, so
    // an ambiguous POST could never replay its own order and dead-ended in
    // CASH_UNCERTAIN. `basketHashOf` now excludes the branch on both sides;
    // the stored replay request still carries it on the wire.
    return basketHashOf({
      storeId: sel.activeStore.id,
      orderType: sel.fulfillment,
      items: cart.lines.map((line) => ({
        productId: line.productId,
        quantity: line.quantity,
        ...(Array.isArray(line.customizations) && line.customizations.length > 0
          ? { customizations: line.customizations as unknown as unknown[] }
          : {}),
        ...(Array.isArray(line.modifiers) && line.modifiers.length > 0
          ? { modifiers: line.modifiers as unknown as unknown[] }
          : {}),
      })),
      ...(sel.fulfillment === "delivery" && address ? { addressId: address.id } : {}),
      ...(cart.promo?.code ? { couponCode: cart.promo.code } : {}),
      ...(sel.fulfillment === "dinein" && checkout.tableNumber
        ? { tableNumber: checkout.tableNumber }
        : {}),
    });
  }

  /**
   * The durable cash attempt that still belongs to the LIVE basket, or null.
   *
   * Screens must use THIS (not `readPendingCashOrder`) before any preflight:
   * an attempt older than the TTL, or one bound to a basket the customer has
   * since replaced, is retired here instead of being replayed. `matchesBasket`
   * tells a recovery of an EARLIER order apart from the current checkout, so
   * the caller never clears a new cart because an old attempt succeeded.
   */
  pendingCashAttempt(): { record: PendingCashOrder; matchesBasket: boolean } | null {
    try {
      // Confirmed ids survive any TTL and any basket: they are the only proof
      // of which order the server wrote. They are reported as NOT this basket
      // unless the live cart still hashes to the same attempt.
      // ROUTE observation: never expire, clear or close stored evidence here.
      const record = peekPendingCashOrder(Date.now(), this.currentBasketHash() ?? undefined);
      if (!record) return null;
      const live = this.currentBasketHash();
      // Via `cashAttemptMatchesBasket`, not raw equality: a legacy stored
      // hash (pre branch-exclusion digest) must still match its own basket.
      return { record, matchesBasket: cashAttemptMatchesBasket(record, live) };
    } catch {
      return null;
    }
  }

  /**
   * CASH ON DELIVERY / PAY AT STORE (owner decision 2026-11-20).
   *
   * The SERVER creates this order: `POST /orders/createCashOrder` resolves the
   * branch, prices every line from the catalogue, enforces the branch's COD
   * switch and per-order ceiling, and stamps `paymentChannel: "cash"`. The app
   * never writes a cash order itself, because the amount a rider collects at
   * the door must be the server's number — not the cart's.
   *
   * The order id is generated here and reused across retries, so a lost
   * response can never create two orders (the route replays its receipt).
   */
  async createCashOrder(
    opts: {
      orderId?: string;
      /** A server total the customer reconfirmed after PRICE_CHANGED (M5). */
      acceptedTotalPaise?: number;
      attemptId?: string;
      zeroDueOnly?: true;
    } = {},
  ): Promise<ApiResult<Order>> {
    const uid = currentScopedUid();
    if (!uid) return fail("UNAUTHENTICATED", "Sign in to place a cash order.");
    // Ownership is reset ONLY by the caller that actually won the account
    // lock. A CASH_BUSY competitor must not erase the in-flight submission's
    // epoch-bound scope (see createCashOrderLocked).
    try {
      // One account lock spans claim, POST and completion. `ifAvailable` yields
      // null instead of queueing a duplicate submit; a dead tab releases its
      // lock and the persisted same-id record is replayed with a new owner.
      const result = await withCashLock(uid, () => this.createCashOrderLocked(opts, uid), {
        ifAvailable: true,
      });
      return result ?? fail("CASH_BUSY", "Another checkout is being finished. Please retry.", true);
    } catch {
      return fail("CASH_STORAGE_UNAVAILABLE", "Your saved checkout could not be read.", true);
    }
  }

  /** Caller MUST hold the account lock; no nested lock acquisition here. */
  private async createCashOrderLocked(
    opts: {
      orderId?: string;
      acceptedTotalPaise?: number;
      attemptId?: string;
      zeroDueOnly?: true;
    },
    uid: string,
  ): Promise<ApiResult<Order>> {
    // Inside the granted lock: the winner owns the submission scope from this
    // point until its POST settles. A declined lock never reaches here.
    setCashSubmissionScope(null);
    let prior: PendingCashOrder | null;
    try {
      // The TTL + basket gate lives in the storage layer: an attempt that is
      // older than the TTL, or that belongs to a basket the customer has since
      // replaced, is retired HERE — so an abandoned COD checkout can never be
      // replayed onto a new basket (A6-c11 item 1).
      const liveBasketHash = this.currentBasketHash();
      prior = readPendingCashOrder(Date.now(), liveBasketHash ?? undefined);
      if (opts.attemptId && (!prior || prior.attemptId !== opts.attemptId || prior.uid !== uid))
        return fail("ATTEMPT_CHANGED", "Please review your current checkout.");
      // P1: an UNCONFIRMED attempt for a DIFFERENT basket must never be
      // implicitly replayed under a fresh completion scope — its success
      // would clear the live cart and navigate to the old order. An explicit
      // `attemptId` replay (a reconfirmed PRICE_CHANGED continuation, whose
      // scope the caller already validated) is the only exemption. A
      // provably never-sent / proven-no-write attempt is retired so the live
      // basket starts fresh; an outcome-unknown one is refused honestly.
      if (
        prior &&
        !prior.confirmed &&
        !opts.attemptId &&
        !cashAttemptMatchesBasket(prior, liveBasketHash)
      ) {
        if (canRetireUnconfirmedForNewBasket(prior, liveBasketHash)) {
          clearPendingCashOrder();
          prior = null;
        } else {
          return fail(
            "CASH_UNCERTAIN",
            "Your previous cash checkout is still being confirmed for a different basket. Check your orders before placing this order.",
            true,
          );
        }
      }
      if (prior) {
        // `readPendingCashOrder` is scoped to the CURRENT account, which may
        // have changed while the lock was being granted. An implicit replay
        // must belong to the account that started this call — the explicit
        // `attemptId` branch above already enforced this; enforce it for
        // every replay so one account's in-flight submit can never replay
        // another account's durable attempt.
        if (prior.uid !== uid) {
          return fail("ATTEMPT_CHANGED", "Please review your current checkout.");
        }
        if (opts.zeroDueOnly && !prior.request.zeroDueOnly) {
          return fail("ATTEMPT_CHANGED", "Finish your previous cash checkout first.");
        }
        // Stamp the completion scope ONLY when this attempt still belongs to
        // the live basket. A confirmed (or explicitly replayed) attempt for a
        // DIFFERENT basket must hydrate without authorising the caller to
        // clear/navigate away the new cart: capturing the live scope here
        // would make that new basket look like the submitted one.
        if (cashAttemptMatchesBasket(prior, liveBasketHash)) {
          setCashSubmissionScope(captureCompletionScope());
        }
        return this.submitCashAttempt(prior, opts.acceptedTotalPaise);
      }
      // Two-tab duplicate: the account lock spans ONE submit, and the cart store
      // is not synced across tabs. Once the first tab's pending record is
      // cleared, a second tab still holding the same basket would POST a second
      // cash order. A durable basket-level marker makes that basket "already
      // ordered" for every tab on this device.
      const placedMarker = readCashBasketMarker(uid);
      if (placedMarker && liveBasketHash && placedMarker.basketHash === liveBasketHash) {
        return fail(
          "CASH_ALREADY_PLACED",
          "This basket already has a cash order - open My Orders to view it.",
          false,
        );
      }
      const online = readPendingOnlineDraft();
      if (online) {
        const retired = await this.retireOnlineAttempt(online);
        if (!retired.success) return retired;
      }
    } catch {
      return fail("CASH_STORAGE_UNAVAILABLE", "Your saved checkout could not be read.", true);
    }
    const cart = useCartStore.getState();
    const sel = useStoreSelection.getState();
    const address = selectSelectedAddress(useAddressStore.getState());
    const checkout = useCheckoutStore.getState();
    if (!sel.activeStore || !sel.fulfillment) {
      return {
        success: false,
        error: {
          code: "MISSING_CONTEXT",
          message: "Store and fulfillment method are required.",
        },
      };
    }
    if (cart.lines.length === 0) {
      return fail("CART_EMPTY", "Your cart is empty.", false);
    }
    // Bind the completion scope to the snapshot that builds the request,
    // BEFORE any await. A scope captured after the totals/branch awaits
    // would describe a basket edited in the meantime and authorise clearing
    // a cart this order was never built from.
    const submissionScope = captureCompletionScope();
    const totalsRes = await cartRepository.calculateTotals();
    if (!totalsRes.success) return totalsRes;
    const minCheck = checkMinimumOrder(
      totalsRes.data.subtotal,
      sel.fulfillment,
      sel.activeStore.pricing?.minOrderAmount,
    );
    if (!minCheck.met) {
      return fail("MIN_ORDER", minOrderShortfallMessage(minCheck), true);
    }

    const isDelivery = sel.fulfillment === "delivery";
    // A ready quote is usable only for THIS outlet and only while unexpired.
    // The same predicate PaymentRepository applies before it sends a quote id.
    const usableQuote =
      checkout.checkoutFees.status === "ready" &&
      isCheckoutFeesUsable(checkout.checkoutFees) &&
      checkout.checkoutFees.storeId === sel.activeStore.id
        ? checkout.checkoutFees
        : null;
    const deliveryQuoteId =
      isDelivery && usableQuote ? (usableQuote.deliveryQuoteId ?? undefined) : undefined;
    const orderId = opts.orderId ?? `ord_${Date.now()}_${generateSecureId(6)}`;
    // Branch binding (chosen design): a ready fee quote records the exact
    // branch it was priced with, and the order carries THAT branch - never
    // one resolved independently afterwards. Only with no bound quote do we
    // resolve from checkout-config (omitted when it states none, so the
    // server resolves it from storeId).
    const quotedCashBranchId = usableQuote
      ? branchIdForQuotedFees(checkout.checkoutFees, sel.activeStore.id)
      : undefined;
    const cashBranchId =
      quotedCashBranchId !== undefined
        ? quotedCashBranchId
        : await outletConfigService.resolveBranchId(sel.activeStore.id);
    const request: CashOrderRequest = {
      orderId,
      storeId: sel.activeStore.id,
      ...(cashBranchId ? { branchId: cashBranchId } : {}),
      orderType: sel.fulfillment,
      items: cart.lines.map((line) => ({
        productId: line.productId,
        quantity: line.quantity,
        ...(Array.isArray(line.customizations) && line.customizations.length > 0
          ? { customizations: line.customizations as unknown as Array<Record<string, unknown>> }
          : {}),
        ...(Array.isArray(line.modifiers) && line.modifiers.length > 0
          ? { modifiers: line.modifiers as unknown as Array<Record<string, unknown>> }
          : {}),
        ...(line.notes ? { notes: line.notes } : {}),
      })),
      // The bill the customer is looking at. The server refuses a different
      // number (PRICE_CHANGED) instead of silently moving it. After an explicit
      // reconfirmation we send the SERVER's total back (M5).
      expectedTotalPaise: opts.zeroDueOnly
        ? 0
        : (opts.acceptedTotalPaise ?? Math.round(totalsRes.data.grandTotal * 100)),
      ...(opts.zeroDueOnly ? { zeroDueOnly: true } : {}),
      ...(deliveryQuoteId ? { deliveryQuoteId } : {}),
      ...(cart.promo?.code ? { couponCode: cart.promo.code } : {}),
      // Owner decision 2026-11-25 (#1): no tip is sent. The gateway never
      // charges one and the rider never receives one, so the payload omits it.
      ...(checkout.orderNotes ? { notes: checkout.orderNotes } : {}),
      ...(sel.fulfillment === "dinein" && checkout.tableNumber
        ? { tableNumber: checkout.tableNumber }
        : {}),
      // Owner decision 2026-11-25 #3: WhatsApp updates are OPT-IN. An explicit
      // boolean is sent so a server default can never opt anyone in: true only
      // when the customer ticked the box in THIS checkout, false otherwise.
      whatsappOptIn: checkout.whatsappOptIn === true,
    };
    const instructions = isDelivery
      ? checkout.deliveryInstructions
      : sel.fulfillment === "takeaway"
        ? checkout.pickupInstructions
        : checkout.diningNotes;
    if (instructions) request.fulfillmentInstructions = instructions;

    // Persist BEFORE the first send. A terminal refusal proves no order was
    // written, so its pending record is cleared; an ambiguous transport failure
    // keeps it so the next Retry replays the exact same request.
    let saved: PendingCashOrder;
    if (isDelivery && address) request.addressId = address.id;
    try {
      const attemptId = generateSecureId(22);
      saved = claimPendingCashOrderUnlocked(uid, attemptId, request);
      // Keep free text out of the durable replay record. In this tab, reuse
      // the original draft through a retry or explicit price confirmation.
      if (saved.attemptId === attemptId) {
        this.cashNotes = {
          attemptId,
          uid,
          lineNotes: request.items.map((item) => item.notes),
          fields: {
            ...(request.notes ? { notes: request.notes } : {}),
            ...(request.fulfillmentInstructions
              ? { fulfillmentInstructions: request.fulfillmentInstructions }
              : {}),
          },
        };
      }
    } catch {
      return fail(
        "CASH_STORAGE_UNAVAILABLE",
        "Cannot safely save this checkout. Please retry.",
        true,
      );
    }
    if (opts.zeroDueOnly && !saved.request.zeroDueOnly) {
      return fail("ATTEMPT_CHANGED", "Finish your previous cash checkout first.");
    }
    // Same rule as the replay path: stamp the (snapshot-bound) scope only
    // while the attempt still matches the LIVE basket. An inherited
    // confirmed attempt for another basket, or a cart changed during the
    // awaits above, must not clear the basket now on screen.
    if (cashAttemptMatchesBasket(saved, this.currentBasketHash())) {
      setCashSubmissionScope(submissionScope);
    }
    const submitted = await this.submitCashAttempt(saved);
    if (submitted.success && submitted.data?.id) {
      // Record the placed basket so a second tab cannot order it again.
      markCashBasketPlaced(uid, saved.basketHash, submitted.data.id);
    }
    return submitted;
  }

  /** Caller MUST hold the account lock; POST + completion stay in one scope. */
  private async submitCashAttempt(
    saved: PendingCashOrder,
    acceptedTotalPaise?: number,
  ): Promise<ApiResult<Order>> {
    const changed = () => fail("ATTEMPT_CHANGED", "This checkout is no longer active.");
    if (!ownsAttempt(saved)) return changed();
    if (saved.confirmed) {
      const uid = currentScopedUid();
      const captured = uid ? this.captureConfirmed(uid, saved.attemptId, saved.orderId) : null;
      if (!captured) return changed();
      return this.hydrateCashOrder(captured);
    }
    const draft = this.cashNotes;
    const hasDraft = draft?.attemptId === saved.attemptId && draft.uid === saved.uid;
    const uid = currentScopedUid();
    if (!uid) return changed();
    const stillUncertain = () =>
      fail("CASH_UNCERTAIN", "We're still confirming your order. Please retry.", true);

    // Storage alone classifies the freshly read record, verifies any accepted
    // total against its exact marker, and prepares the outbound paise/proof in
    // one write under the account lock. No caller-supplied lifecycle here.
    let prepared: ReturnType<typeof prepareCashSend>;
    try {
      prepared = prepareCashSend({
        uid,
        attemptId: saved.attemptId,
        orderId: saved.orderId,
        expectedTotalPaise: saved.request.expectedTotalPaise,
        ...(acceptedTotalPaise !== undefined ? { acceptedTotalPaise } : {}),
        sessionNonce: generateSecureId(12),
      });
    } catch {
      return fail("CASH_STORAGE_UNAVAILABLE", "Your saved checkout could not be read.", true);
    }
    if (!prepared) return changed();
    const proof = prepared.proof;
    const unresolvedBefore = prepared.unresolved;

    let created: Awaited<ReturnType<typeof createCashOrderOnServer>>;
    try {
      created = await createCashOrderOnServer(
        {
          ...prepared.request,
          ...(hasDraft ? draft.fields : {}),
          items: withCookingNotes(prepared.request.items, hasDraft ? draft.lineNotes : []),
          // Bound fields come only from the validated snapshot/proof.
          orderId: proof.orderId,
          attemptId: proof.attemptId,
          expectedTotalPaise: proof.expectedTotalPaise,
        },
        // The body belongs to the uid this attempt was pinned to; the service
        // refuses when the LIVE SDK user is a different account (cross-tab
        // switch between the fence and the POST).
        { expectedUid: uid },
      );
    } catch {
      // Ambiguous transport: keep the tentative record for a same-ID replay.
      completeCashSubmit(proof, { kind: "ambiguous" });
      return fail(
        "CASH_TRANSPORT_UNAVAILABLE",
        "We couldn't place your order. Please retry.",
        true,
      );
    }
    if (!ownsAttempt(saved)) return changed();

    if (!created.success) {
      if (saved.request.zeroDueOnly && created.error.code === "PRICE_CHANGED") {
        // Only the locked, exact-identity completion may authorize a clear.
        if (!completeCashSubmit(proof, { kind: "ambiguous" })) return changed();
        if (unresolvedBefore) return stillUncertain();
        clearPendingCashOrder();
        if (hasDraft && this.cashNotes === draft) this.cashNotes = undefined;
        return created; // no attempt id: never offer a cash reconfirmation
      }
      if (created.error.code === "PRICE_CHANGED") {
        const authoritativePaise = cashPriceChangedPaise(created.error);
        if (unresolvedBefore) {
          // A reprice describes only THIS invocation; an earlier send may still
          // finish. Keep uncertainty at the seam, never offer fresh tender.
          if (!completeCashSubmit(proof, { kind: "ambiguous" })) return changed();
          return stillUncertain();
        }
        if (authoritativePaise === null) {
          if (!completeCashSubmit(proof, { kind: "ambiguous" })) return changed();
          return created;
        }
        if (!completeCashSubmit(proof, { kind: "price_changed", paise: authoritativePaise }))
          return changed();
        return {
          ...created,
          error: {
            ...created.error,
            details: { ...created.error.details, attemptId: saved.attemptId },
          },
        };
      }
      if (!completeCashSubmit(proof, { kind: "ambiguous" })) return changed();
      if (unresolvedBefore) return stillUncertain();
      if (created.error.retryable === false && VERIFIED_CASH_NO_WRITE.has(created.error.code)) {
        clearPendingCashOrder();
        if (hasDraft && this.cashNotes === draft) this.cashNotes = undefined;
      }
      return created;
    }

    if (saved.request.zeroDueOnly && created.data.cashDuePaise !== 0) {
      if (!completeCashSubmit(proof, { kind: "ambiguous" })) return changed();
      return fail(
        "RECEIPT_UNAVAILABLE",
        "We couldn't confirm the zero-due order. Check your orders before trying again.",
      );
    }

    if (
      !completeCashSubmit(proof, {
        kind: "confirmed",
        receiptId: created.data.orderId,
        cashDuePaise: created.data.cashDuePaise,
      })
    )
      return stillUncertain(); // mismatched receipt: keep draft, no hydration
    // Capture the exact confirmed incarnation applied above, inside the lock.
    const captured = this.captureConfirmed(uid, proof.attemptId, created.data.orderId);
    if (!captured) return stillUncertain();
    // Only a MATCHING confirmation may dispose the in-memory draft.
    if (hasDraft && this.cashNotes === draft) this.cashNotes = undefined;
    return this.hydrateCashOrder(captured);
  }

  /**
   * The confirmed cash order id to recover BEFORE checkout preflight (M4 r2).
   * No network call, no write: the payment screen can navigate straight to the
   * receipt even when the cart/store context is gone after a reload.
   */
  pendingCashOrderId(): string | null {
    return peekConfirmedCashOrderId();
  }

  /** Exact confirmed incarnation captured INSIDE the lock, before any await. */
  private captureConfirmed(uid: string, attemptId: string, orderId: string) {
    const record = readPendingCashOrder();
    if (
      !record ||
      !record.confirmed ||
      record.uid !== uid ||
      record.attemptId !== attemptId ||
      record.orderId !== orderId ||
      (record.generation !== undefined &&
        (!Number.isSafeInteger(record.generation) || record.generation < 1))
    )
      return null;
    return { uid, attemptId, orderId, generation: record.generation ?? 0 };
  }

  /** Read a cash order's server document back into the UI (M4 retry path). */
  private async hydrateCashOrder(
    captured: NonNullable<ReturnType<OrderRepository["captureConfirmed"]>>,
  ): Promise<ApiResult<Order>> {
    // The captured confirmed identity is required authority, bound before await.
    const orderId = captured.orderId;
    const hydrated = await this.service.getOrder(orderId);
    if (currentScopedUid() !== captured.uid)
      return fail("ATTEMPT_CHANGED", "This checkout is no longer active.");
    if (hydrated.success && hydrated.data?.id === orderId) {
      // ONE conjunctive gate: the exact confirmed compare-and-clear, performed
      // under the lock BEFORE any publication. Its boolean result is honoured.
      const cleared = clearConfirmedCashReceiptUnlocked(
        captured.uid,
        captured.attemptId,
        captured.orderId,
        captured.generation,
      );
      if (!cleared) return fail("ATTEMPT_CHANGED", "This checkout is no longer active.");
      const order = hydrated.data;
      useOrdersStore.getState().upsert(order);
      useOrdersStore.getState().setActiveOrderId(order.id);
      return ok(order);
    }
    return fail(
      "ORDER_SYNC_PENDING",
      "Your order was placed, but we couldn't load it yet. Check your orders before trying again.",
      true,
    );
  }

  /** Create the payable order draft on the server; never write Firestore here. */
  async createOnlineDraft(
    opts: {
      orderId?: string;
      deliveryQuoteId?: string;
      /**
       * The branch the caller has already bound this attempt to (the ready
       * quote's branch, resolved ONCE by PaymentRepository). `null` means
       * "bound branchless — omit it, do not resolve a different one".
       * `undefined` (omitted) lets this method bind from the ready quote,
       * falling back to checkout-config resolution.
       */
      branchId?: string | null;
    } = {},
  ): Promise<ApiResult<OnlineDraftReceipt>> {
    const uid = currentScopedUid();
    if (!uid) return fail("UNAUTHENTICATED", "Sign in to place an online order.");
    let prior: PendingOnlineDraft | null;
    try {
      prior = readPendingOnlineDraft();
    } catch {
      return fail(
        "ONLINE_DRAFT_STORAGE_UNAVAILABLE",
        "Your saved checkout could not be read.",
        true,
      );
    }
    const cart = useCartStore.getState();
    const sel = useStoreSelection.getState();
    const address = selectSelectedAddress(useAddressStore.getState());
    const checkout = useCheckoutStore.getState();
    const totalsRes = await cartRepository.calculateTotals();
    if (!totalsRes.success) return totalsRes;
    if (!sel.activeStore || !sel.fulfillment) {
      return fail("MISSING_CONTEXT", "Store and fulfillment method are required.");
    }
    const minCheck = checkMinimumOrder(
      totalsRes.data.subtotal,
      sel.fulfillment,
      sel.activeStore.pricing?.minOrderAmount,
    );
    if (!minCheck.met) return fail("MIN_ORDER", minOrderShortfallMessage(minCheck), true);
    if (sel.fulfillment === "delivery" && !address)
      return fail("ADDRESS_REQUIRED", "Select a delivery address.");
    if (sel.fulfillment === "dinein" && !checkout.tableNumber.trim())
      return fail("TABLE_REQUIRED", "Enter a table number.");

    const attemptId = generateSecureId(22);
    const usableQuote =
      checkout.checkoutFees.status === "ready" &&
      isCheckoutFeesUsable(checkout.checkoutFees) &&
      checkout.checkoutFees.storeId === sel.activeStore.id
        ? checkout.checkoutFees
        : null;
    const quoteId = opts.deliveryQuoteId ?? (usableQuote ? usableQuote.deliveryQuoteId : undefined);
    // Branch binding: an explicit caller branch (already bound by the
    // payment repository) wins; otherwise the ready quote's branch; only
    // with no bound quote do we resolve from checkout-config. A branchless
    // bound quote stays branchless — the server resolves it from storeId.
    const quotedOnlineBranchId = usableQuote
      ? branchIdForQuotedFees(checkout.checkoutFees, sel.activeStore.id)
      : undefined;
    const onlineBranchId =
      opts.branchId !== undefined
        ? opts.branchId
        : quotedOnlineBranchId !== undefined
          ? quotedOnlineBranchId
          : await outletConfigService.resolveBranchId(sel.activeStore.id);
    const request: OnlineDraftRequest = {
      orderId: opts.orderId ?? `ord_${Date.now()}_${generateSecureId(6)}`,
      attemptId,
      storeId: sel.activeStore.id,
      ...(onlineBranchId ? { branchId: onlineBranchId } : {}),
      orderType: sel.fulfillment,
      items: cart.lines.map((line) => ({
        productId: line.productId,
        quantity: line.quantity,
        ...(Array.isArray(line.customizations) && line.customizations.length
          ? { customizations: line.customizations as unknown as Array<Record<string, unknown>> }
          : {}),
        ...(Array.isArray(line.modifiers) && line.modifiers.length
          ? { modifiers: line.modifiers as unknown as Array<Record<string, unknown>> }
          : {}),
        ...(line.notes ? { notes: line.notes } : {}),
      })),
      ...(sel.fulfillment === "delivery" && quoteId ? { deliveryQuoteId: quoteId } : {}),
      ...(sel.fulfillment === "delivery" && address ? { addressId: address.id } : {}),
      ...(cart.promo?.code ? { couponCode: cart.promo.code } : {}),
      // Owner decision 2026-11-25 (#1): no tip on the online draft either.
      ...(checkout.orderNotes ? { notes: checkout.orderNotes } : {}),
      ...(sel.fulfillment === "dinein" && checkout.tableNumber
        ? { tableNumber: checkout.tableNumber }
        : {}),
      // WhatsApp consent travels with the draft: explicit boolean, true only
      // when ticked (owner decision 2026-11-25 #3).
      whatsappOptIn: checkout.whatsappOptIn === true,
    };
    const instructions =
      sel.fulfillment === "delivery"
        ? checkout.deliveryInstructions
        : sel.fulfillment === "takeaway"
          ? checkout.pickupInstructions
          : checkout.diningNotes;
    if (instructions) request.fulfillmentInstructions = instructions;

    let saved: PendingOnlineDraft;
    try {
      if (prior && !sameOnlineDraftContext(prior.request, minimalOnlineDraftRequest(request))) {
        const retired = await this.retireOnlineAttempt(prior);
        if (!retired.success) return retired;
        request.orderId = `ord_${Date.now()}_${generateSecureId(6)}`;
      }
      saved = await claimPendingOnlineDraft(uid, attemptId, request);
      if (!sameOnlineDraftContext(saved.request, minimalOnlineDraftRequest(request))) {
        return fail(
          "CHECKOUT_CONTEXT_CHANGED",
          "Your checkout changed. Review the current cart before retrying.",
          true,
        );
      }
    } catch {
      return fail(
        "ONLINE_DRAFT_STORAGE_UNAVAILABLE",
        "Cannot safely save this checkout. Please retry.",
        true,
      );
    }
    // The verified current basket also supplies free text for an inherited
    // claim: its first POST may not have reached the server. Bind these notes
    // to this submission, not to repository lifetime or durable storage.
    return this.submitOnlineDraft(saved, request);
  }

  private async submitOnlineDraft(
    saved: PendingOnlineDraft,
    verified: OnlineDraftRequest,
  ): Promise<ApiResult<OnlineDraftReceipt>> {
    if (!ownsOnlineDraftAttempt(saved))
      return fail("ATTEMPT_CHANGED", "This checkout is no longer active.");
    // `notesDigest` is a local-only change detector on saved.request; the
    // server's createOnlineDraftSchema is `.strict()` and rejects it with 400.
    const { notesDigest: _notesDigest, ...wireRequest } = saved.request;
    const created = await createOnlineDraftOnServer(
      {
        ...wireRequest,
        ...(verified.notes ? { notes: verified.notes } : {}),
        ...(verified.fulfillmentInstructions
          ? { fulfillmentInstructions: verified.fulfillmentInstructions }
          : {}),
        items: withCookingNotes(
          wireRequest.items,
          verified.items.map((item) => item.notes),
        ),
        attemptId: saved.attemptId,
      },
      { expectedUid: saved.uid ?? undefined },
    );
    if (!ownsOnlineDraftAttempt(saved))
      return fail("ATTEMPT_CHANGED", "This checkout is no longer active.");
    if (!created.success && created.error.details?.draftRefused === true) {
      // A HTTP refusal alone cannot rule out a concurrent tab having committed.
      // Clear only after the server fences the attempt and any never-payable doc.
      await this.retireOnlineAttempt(saved);
    }
    if (
      !created.success &&
      (created.error.code === "ORDER_DRAFT_INVALID" || created.error.code === "DRAFT_NOT_OPEN")
    ) {
      // The server PROVED this draft cannot be replayed (order paid, cancelled
      // by the expiry sweep, closed or hash-changed). Clear our local replay
      // pointer ONLY after fresh server truth proves no payment is in flight
      // (proven uncaptured or already settled/paid); a merely ambiguous read
      // keeps the durable record rather than risk orphaning a live payment.
      if (await this.canDiscardLocalDraftAfterRefusal(saved.orderId)) {
        this.clearPendingOnlineOrder(saved.orderId);
      }
    }
    // The pending draft remains durable until the gateway intent is safely
    // bound/reconciled; a second tab must reuse this same order and attempt.
    return created;
  }

  private async canDiscardLocalDraftAfterRefusal(orderId: string): Promise<boolean> {
    const service = this.service as {
      refreshOrderStrict?: (id: string) => Promise<ApiResult<Order | null>>;
    };
    if (typeof service.refreshOrderStrict !== "function") return false;
    let fresh: ApiResult<Order | null>;
    try {
      fresh = await service.refreshOrderStrict(orderId);
    } catch {
      return false;
    }
    if (!fresh || !fresh.success) return false;
    // Proven absent on the server (or not visible to this account): no order
    // exists that this checkout could pay. Otherwise require proven non-paying.
    if (!fresh.data) return true;
    return isServerOrderProvenNotPaying(fresh.data as unknown as Record<string, any>);
  }

  private async retireOnlineAttempt(saved: PendingOnlineDraft): Promise<ApiResult<void>> {
    if (!ownsOnlineDraftAttempt(saved))
      return fail("ATTEMPT_CHANGED", "This checkout is no longer active.");
    const retired = await retireOnlineDraftOnServer(saved.orderId, saved.attemptId);
    if (!retired.success) {
      // Server refused retirement as not-open/invalid. Only clear and continue
      // when fresh server order truth proves this draft is NOT paying; NEVER
      // clear on DRAFT_PAYMENT_IN_PROGRESS or unconfirmed/network failures.
      if (
        (retired.error.code === "ORDER_DRAFT_INVALID" || retired.error.code === "DRAFT_NOT_OPEN") &&
        ownsOnlineDraftAttempt(saved) &&
        (await this.canDiscardLocalDraftAfterRefusal(saved.orderId)) &&
        ownsOnlineDraftAttempt(saved)
      ) {
        this.clearPendingOnlineOrder(saved.orderId);
        return ok(undefined);
      }
      return retired;
    }
    if (!ownsOnlineDraftAttempt(saved))
      return fail("ATTEMPT_CHANGED", "This checkout is no longer active.");
    this.clearPendingOnlineOrder(saved.orderId);
    return retired;
  }

  pendingOnlineOrderId(): string | null {
    try {
      return pendingOnlineDraftId();
    } catch {
      return null;
    }
  }
  clearPendingOnlineOrder(orderId?: string): void {
    let currentOrderId: string | null;
    try {
      currentOrderId = orderId ? (readPendingOnlineDraft()?.orderId ?? null) : null;
    } catch {
      // Unreadable record: this explicit clear call is the recovery path out
      // of the dead end. Reads alone never discard it silently.
      clearUnreadablePendingOnlineDraft();
      return;
    }
    if (orderId && currentOrderId !== orderId) return;
    clearPendingOnlineDraft();
  }

  /**
   * Explicit user-action recovery for an unreadable pending online draft:
   * removes the corrupt record so checkout can start fresh, and never
   * touches a readable one. Returns true only if a record was discarded.
   */
  discardUnreadablePendingOnlineOrder(): boolean {
    return clearUnreadablePendingOnlineDraft();
  }

  /**
   * Explicit user-action recovery for an unreadable pending CASH record. A
   * corrupt record made every retry answer CASH_STORAGE_UNAVAILABLE, so the
   * operator could never check out again until localStorage was cleared by hand.
   */
  discardUnreadablePendingCashOrder(): boolean {
    return clearUnreadablePendingCashOrder();
  }

  /** "Start fresh checkout": drop either unreadable durable record, if present. */
  discardUnreadablePendingCheckout(): { cash: boolean; online: boolean } {
    return {
      cash: this.discardUnreadablePendingCashOrder(),
      online: this.discardUnreadablePendingOnlineOrder(),
    };
  }

  /**
   * R24 — paid-order finalization (read-only, server truth).
   *
   * After backend verify confirms the pending `orders/{id}` doc, callers
   * must land HERE. The retired client create path could overwrite
   * server-owned payment/status/totals on the confirmed id; this path only
   * reads server truth.
   *
   * Delegates to `ordersService.finalizePaidOrder`, which reads the doc
   * fresh from the server and validates owner binding + server-paid state
   * + the expected transaction id. This layer only hydrates the UI store
   * from that SERVER-truth result: failures never touch the store and
   * never mint a placeholder order (no false order, no new id).
   */
  async finalizePaidOrder(opts: {
    confirmedOrderId?: string;
    transactionId?: string;
  }): Promise<ApiResult<Order>> {
    const res = await this.service.finalizePaidOrder({
      confirmedOrderId: opts.confirmedOrderId ?? "",
      expectedTransactionId: opts.transactionId,
    });
    if (res.success && res.data) {
      useOrdersStore.getState().upsert(res.data);
      useOrdersStore.getState().setActiveOrderId(res.data.id);
    }
    return res;
  }

  // -- Actions ---------------------------------------------------------

  /**
   * Persist the WhatsApp order-alert opt-in via POST /orders/whatsappOptIn
   * (server-stamped consent timestamp). Upserts the store ONLY on a confirmed
   * server success so readers never claim an unstamped/failed opt-in.
   */
  async setWhatsappOptIn(id: string, optIn: boolean): Promise<ApiResult<Order>> {
    const res = await this.service.setWhatsappOptIn(id, optIn);
    if (res.success) useOrdersStore.getState().upsert(res.data);
    return res;
  }

  async cancelOrder(id: string): Promise<ApiResult<Order | null>> {
    const res = await this.service.cancelOrder(id);
    if (res.success && res.data) useOrdersStore.getState().upsert(res.data);
    return res;
  }

  /**
   * Send a star rating to the store (POST /orders/rate, server-owned).
   * The card keeps its on-device copy only as an offline cache: success is
   * reported only on a real 2xx, failures keep the form so the customer can
   * retry. No store mutation — ratings do not change order state.
   */
  async submitRating(input: {
    orderId: string;
    stars: number;
    tags?: string[];
    comment?: string;
  }): Promise<ApiResult<{ ok: true }>> {
    return this.service.submitRating(input);
  }

  /**
   * PAYMENTS_CONTRACT_SPEC §3: an order created BEFORE the gateway opened is
   * "payment pending" — a failed verification must mark it failed (never
   * leave a phantom pending order, and never mark it paid client-side).
   */
  async markPaymentFailed(id: string): Promise<ApiResult<Order>> {
    const res = await this.service.markPaymentFailed(id);
    if (res.success) useOrdersStore.getState().upsert(res.data);
    return res;
  }

  /** Placeholder — Support screen hand-off. */
  async contactStore(id: string): Promise<ApiResult<{ phone: string | null }>> {
    const res = await this.getOrder(id);
    if (!res.success) return res;
    return ok({ phone: res.data?.store.phone ?? null });
  }

  /**
   * Canonical customer tracking URL for an order. Delegates to the pure
   * utils/trackUrl helper (unit-tested; keeps this repo method honest).
   */
  buildTrackUrl(id: string, origin?: string): string {
    return buildTrackUrl(id, origin);
  }

  /**
   * Compose a share payload. Uses the Web Share API where available
   * (see route handler); repository only produces the message.
   */
  async buildShareMessage(id: string): Promise<ApiResult<{ title: string; text: string }>> {
    const res = await this.getOrder(id);
    if (!res.success) return res;
    const order = res.data;
    if (!order) {
      return {
        success: false,
        error: { code: "NOT_FOUND", message: "Order not found." },
      };
    }
    const shareStatus =
      typeof order.status === "string"
        ? resolveStatus((order.status as unknown as string).trim().toUpperCase())
        : (order.status ?? resolveStatus("UNKNOWN"));
    return ok({
      title: `Burgonomics order ${order.shortCode}`,
      text: `My order ${order.shortCode} from ${order.store?.name ?? "Burgonomics"} — status: ${shareStatus.label}.`,
    });
  }

  // -- Tracking --------------------------------------------------------

  async getTracking(id: string): Promise<ApiResult<OrderTrackingSnapshot | null>> {
    return this.service.getTracking(id);
  }

  /**
   * Start a repository-managed real-time tracking subscription (<5s sync).
   * Backed by Firestore onSnapshot listeners with graceful polling fallback.
   */
  subscribeTracking(
    id: string,
    listener: TrackingListener,
    options: SubscribeOptions = {},
  ): TrackingSubscription {
    const intervalMs = options.intervalMs ?? 8000;
    // `this` is not available inside the hoisted helpers below, so the tracking
    // service is captured once (it never changes for a repository instance).
    const trackingService = this.service;
    let stopped = false;
    // Once the order reaches a terminal status, no trigger (timer, Firestore
    // snapshot, visibility, `refresh()`) may issue further `getTracking`
    // server reads. Unlike `stopped` alone, terminal latching also tears down
    // the snapshot listener and visibility listener immediately.
    let terminalLatched = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let fsUnsubscribe: (() => void) | null = null;
    let visibilityListening = false;
    // W10-R1-F5: ONE pull at a time per subscription. The poll timer, a manual
    // `refresh()` and a Firestore snapshot event used to start three
    // independent `getTracking` chains, so two responses could settle out of
    // order and an older snapshot could overwrite a newer status. Overlapping
    // callers now JOIN the in-flight pull (coalescing) instead of adding one.
    let inFlight: Promise<void> | null = null;

    function isDocumentHidden(): boolean {
      return typeof document !== "undefined" && document.visibilityState === "hidden";
    }

    function clearTimer(): void {
      if (timer) clearTimeout(timer);
      timer = null;
    }

    function isTerminalTrackingSnapshot(snap: OrderTrackingSnapshot): boolean {
      return Boolean(
        snap.status?.terminal ||
        snap.status?.kind === "cancelled" ||
        snap.status?.kind === "failed",
      );
    }

    function armTimer(): void {
      clearTimer();
      if (stopped || terminalLatched) return;
      timer = setTimeout(() => {
        timer = null;
        if (stopped || terminalLatched) return;
        if (isDocumentHidden()) {
          // Background tab: skip the server round-trip and re-arm so polling
          // resumes on cadence (or immediately on `visibilitychange`).
          armTimer();
          return;
        }
        void pull();
      }, intervalMs);
    }

    function removeVisibilityListener(): void {
      if (!visibilityListening || typeof document === "undefined") return;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      visibilityListening = false;
    }

    function latchTerminal(): void {
      if (terminalLatched) return;
      terminalLatched = true;
      clearTimer();
      if (fsUnsubscribe) {
        fsUnsubscribe();
        fsUnsubscribe = null;
      }
      removeVisibilityListener();
    }

    function onVisibilityChange(): void {
      if (stopped || terminalLatched) return;
      if (typeof document === "undefined" || document.visibilityState !== "visible") {
        return;
      }
      // Immediate catch-up read on returning to the tab, plus a freshly armed
      // fallback timer (both paths clear any prior timer, never double-arm).
      armTimer();
      void pull();
    }

    async function pullOnce(): Promise<void> {
      if (stopped || terminalLatched) return;
      const res = await trackingService.getTracking(id);
      if (stopped || terminalLatched) return;
      if (res.success && res.data) {
        listener(res.data);
        if (isTerminalTrackingSnapshot(res.data)) {
          latchTerminal();
          return;
        }
      } else if (!res.success) {
        options.onError?.(res.error);
      } else {
        // success with NO data: the order is not (or no longer) visible to
        // this account — deleted doc, wrong id, or another user's order. Map
        // results used to fall through BOTH branches, which polled forever
        // with the UI stuck at the loading state. Treat not-found as
        // terminal: surface it once and stop the poll; the Firestore
        // listener below remains for a doc that reappears.
        options.onError?.({
          code: "TRACKING_NOT_FOUND",
          message: "Order not found.",
        });
        return; // stop polling
      }
      armTimer();
    }

    function pull(): Promise<void> {
      if (stopped || terminalLatched) return Promise.resolve();
      if (inFlight) return inFlight;
      const started = (async () => {
        try {
          await pullOnce();
        } catch (err: unknown) {
          // A thrown transport error is the same outcome as a returned failure:
          // surface it and keep the poll's cadence. The latch is cleared in
          // `finally` (below) so the next tick or manual refresh can retry
          // instead of awaiting a dead promise forever.
          logger.warn("orders.tracking_refresh_failed", {
            id,
            message: err instanceof Error ? err.message : String(err),
          });
          options.onError?.({
            code: "TRACKING_REFRESH_FAILED",
            message: "Couldn't refresh live tracking. Retrying.",
          });
          armTimer();
        } finally {
          inFlight = null;
        }
      })();
      inFlight = started;
      return started;
    }

    // Initialize real-time Firestore onSnapshot listener
    void (async () => {
      try {
        const { db } = await import("@/core/config/firebase");
        const { doc, onSnapshot } = await import("firebase/firestore");
        if (stopped || terminalLatched) return;

        const unsub = onSnapshot(
          doc(db, "orders", id),
          (snapshot) => {
            if (stopped || terminalLatched || !snapshot.exists()) return;
            // Hidden tab: the live listener stays bound for cache/UI freshness,
            // but we do not issue a server `getTracking` read per hidden write.
            if (isDocumentHidden()) return;
            // A snapshot is a refresh trigger, not a second chain: it joins an
            // in-flight pull or starts the single one (which also re-arms the
            // fallback poll, so the cadence survives an event burst).
            void pull();
          },
          (err) => {
            if (stopped || terminalLatched) return;
            logger.warn("orders.tracking_snapshot_failed", {
              id,
              message: err?.message,
            });
            options.onError?.({
              code: "TRACKING_SNAPSHOT_FAILED",
              message: err?.message || "Live tracking connection failed.",
            });
          },
        );
        if (typeof unsub !== "function") return;
        if (stopped || terminalLatched) {
          unsub();
          return;
        }
        fsUnsubscribe = unsub;
      } catch (err: unknown) {
        logger.warn("orders.tracking_bind_failed", {
          id,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    })();

    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener("visibilitychange", onVisibilityChange);
      visibilityListening = true;
    }

    void pull();

    // `refresh` is a manual/window-event re-fetch. It drops the pending timer
    // (so the joined pull is the only chain) and awaits that same coalesced
    // pull: overlapping refreshes share one request instead of racing. Once
    // terminal, an order's tracking state no longer changes, so `refresh()`
    // (including `online`-triggered refreshes) is a no-op rather than a read.
    const refresh = async () => {
      if (stopped || terminalLatched) return;
      clearTimer();
      await pull();
    };

    return {
      stop: () => {
        stopped = true;
        clearTimer();
        if (fsUnsubscribe) {
          fsUnsubscribe();
          fsUnsubscribe = null;
        }
        removeVisibilityListener();
      },
      refresh,
    };
  }
}

export const orderRepository = new OrderRepository();
