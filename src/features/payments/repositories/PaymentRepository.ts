/**
 * PaymentRepository — the single entry point the UI uses for anything
 * payment-related. Wraps `paymentsService` (the live HTTP client for every
 * payment endpoint below) and adapts the response envelope into stable shapes.
 *
 * The injectable `service` seam exists so tests can substitute a fake; the
 * production default is always the real client, and the method signatures and
 * returns (ApiResult<T>) stay identical so no screen changes are needed.
 *
 *   POST   /createPaymentOrder   → createOrder    (paymentsService.ts)
 *   POST   /verifyPayment        → verifyPayment  (paymentsService.ts)
 *
 * Those two are the ONLY customer payment routes. `/refund` and `/webhook` are
 * server-to-server and are never called from the app. There is NO cancellation,
 * retry or preflight route: `cancelPayment` and `getPaymentStatus` fail closed
 * locally without any HTTP call, `retryPayment` is just `createPaymentOrder`
 * (the server's idempotency key decides reuse), and `validateForPayment` is a
 * client-side cart/store/geofence check that never dials.
 */
import type { ApiResult } from "@/core/network/http";
import { fail, ok } from "@/core/network/http";
import { logger } from "@/core/logging/logger";
import type { CartTotals } from "@/features/cart/models";

/**
 * Stable 128-bit FNV-1a hash of the checkout identity, hex-encoded.
 *
 * Determinism IS the safety property here: the same identity must yield the
 * same idempotency key after a reload (a fresh repository instance), so the
 * server resolves the retry to the intent already minted instead of a second
 * payable Razorpay order. This is not a secret or an auth token — anyone who
 * can compute it still needs the server to revalidate the intent binding
 * (same internal order + cart fingerprint) before anything is reused, which
 * `razorpay.service.ts` does on every hit.
 */
function stableCheckoutHash(identity: string): string {
  const OFFSET_BASIS_128 = 0x6c62272e07bb014262b821756295c58dn;
  const PRIME_128 = (1n << 88n) + (1n << 8n) + 0x3bn;
  const MASK_128 = (1n << 128n) - 1n;
  let hash = OFFSET_BASIS_128;
  for (let i = 0; i < identity.length; i += 1) {
    hash ^= BigInt(identity.charCodeAt(i));
    hash = (hash * PRIME_128) & MASK_128;
  }
  return hash.toString(16).padStart(32, "0");
}
import { paymentsService } from "@/features/payments/services/paymentsService";
import type {
  PaymentOrder,
  PaymentPreflight,
  PaymentResult,
  PaymentStatus,
  PaymentVerification,
} from "@/features/payments/models";
import { cartRepository } from "@/features/cart/repositories/CartRepository";
import { useCartStore } from "@/features/cart/state/cartStore";
import { useStoreSelection } from "@/features/stores/state/storeStore";
import {
  DEFAULT_DELIVERY_RADIUS_KM,
  getDeliveryDistanceKm,
  isStoreInDeliveryArea,
} from "@/features/stores/utils/serviceArea";
import * as authStoreModule from "@/features/auth/state/authStore";
import { useAuthStore, selectIsAuthenticated } from "@/features/auth/state/authStore";
import { useAddressStore, selectSelectedAddress } from "@/features/addresses";

import { useCheckoutStore } from "@/features/checkout/state/checkoutStore";
import { orderRepository } from "@/features/orders/repositories/OrderRepository";
import {
  usePaymentStore,
  loadPaymentReconciliation,
  hydratePaymentReconciliation,
  computeBasketHash,
  isBasketEmpty,
  releaseStalePaidBasketGuard,
} from "@/features/payments/state/paymentStore";
import { toStoreSnapshot, type Order } from "@/features/orders/models";
import {
  resumeContextFromOrder,
  resumeDisplayTotals,
} from "@/features/payments/utils/resumeContext";
import { checkMinimumOrder, minOrderShortfallMessage } from "@/shared/pricing/pricingEngine";
import { outletConfigService } from "@/features/stores/services/outletConfigService";
import {
  branchIdForQuotedFees,
  isCheckoutFeesUsable,
} from "@/features/checkout/state/checkoutFeesTypes";
import { onAuthUidChange } from "@/features/auth/utils/scopedPersistence";

const AUTH_CHANGED_MESSAGE = "Your account changed during checkout. Please review and try again.";

function currentAuthUid(): string | null {
  return useAuthStore.getState().user?.id ?? null;
}

/**
 * Defensive read of the auth identity epoch. Hermetic harnesses may replace
 * the auth store without this export (Vitest mock namespaces throw on missing
 * exports), so absence/throw degrades to `undefined` and the uid fence remains.
 */
function readPaymentIdentityEpoch(): number | undefined {
  try {
    const accessor = (authStoreModule as unknown as { currentIdentityEpoch?: () => unknown })
      .currentIdentityEpoch;
    const value = typeof accessor === "function" ? accessor() : undefined;
    return typeof value === "number" && Number.isFinite(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Monotonic auth-identity generation. Every uid transition (login, logout,
 * account switch, or same-uid re-login) bumps it, invalidating any checkout
 * binding captured by an older generation.
 */
let paymentAuthEpoch = 0;
let lastPaymentAuthUid: string | null | undefined = undefined;
const activePaymentRepositories = new Set<PaymentRepository>();

export class PaymentRepository {
  readonly name = "PaymentRepository";

  constructor(private readonly service = paymentsService) {
    activePaymentRepositories.add(this);
  }

  private lastIdempotencyIdentity: string | null = null;
  private lastIdempotencyKey: string | null = null;

  /**
   * CUS-09: the checkout this repository has ALREADY created — the internal
   * `orders/{id}` document plus the Razorpay order bound to it.
   *
   * The server owns `orders/{id}` creation. This is the explicit "draft and
   * gateway intent already bound" signal: a second call for the SAME
   * fingerprint and internal order id reuses the record instead of minting a
   * new draft or gateway order. It is set only after the server draft and
   * gateway call both succeed; ambiguous failures keep the durable attempt.
   */
  private createdCheckout: {
    fingerprint: string;
    /**
     * D1: the delivery quote this gateway order was minted against. A re-quote
     * (409 DELIVERY_QUOTE_EXPIRED, or an expiry refresh) changes the payable
     * amount, and the server answers a known idempotency key BEFORE it validates
     * the quote — so the cached gateway order may never be handed back for a
     * different quote. It then needs a new attempt on a new document.
     */
    deliveryQuoteId: string | null;
    internalOrderId: string;
    gatewayOrder: PaymentOrder | null;
  } | null = null;
  /** Identity generation that authored `createdCheckout`. */
  private createdCheckoutUid: string | null = null;
  private createdCheckoutEpoch = -1;
  private createdCheckoutIdentityEpoch: number | undefined = undefined;

  /** Drops the cached internal-order/gateway binding (called on auth change). */
  resetAuthScope(): void {
    this.createdCheckout = null;
    this.createdCheckoutUid = null;
    this.createdCheckoutEpoch = -1;
    this.createdCheckoutIdentityEpoch = undefined;
  }

  private readCreatedCheckout(uid: string | null) {
    if (!this.createdCheckout) return null;
    const liveIdentityEpoch = readPaymentIdentityEpoch();
    if (
      this.createdCheckoutUid !== uid ||
      this.createdCheckoutEpoch !== paymentAuthEpoch ||
      (liveIdentityEpoch !== undefined &&
        this.createdCheckoutIdentityEpoch !== liveIdentityEpoch) ||
      currentAuthUid() !== uid
    ) {
      this.resetAuthScope();
      return null;
    }
    return this.createdCheckout;
  }

  private recordCreatedCheckout(
    record: NonNullable<PaymentRepository["createdCheckout"]>,
    uid: string | null,
  ): void {
    this.createdCheckout = record;
    this.createdCheckoutUid = uid;
    this.createdCheckoutEpoch = paymentAuthEpoch;
    this.createdCheckoutIdentityEpoch = readPaymentIdentityEpoch();
  }

  /**
   * Idempotency key DERIVED from the checkout identity (fingerprint +
   * internal order id; a resumed attempt's identity already carries its
   * re-quote fields): retries of the same checkout reuse the open gateway
   * order instead of minting a second payable one — including after a page
   * reload, where this instance and its cache are gone but the identity is
   * rebuilt identically from the persisted cart/checkout state and the
   * durable pending draft id. The in-memory cache below is only a
   * memoization of that pure derivation, never the source of the key: a
   * changed basket (fingerprint) or a fresh document (re-quote) changes the
   * identity and therefore mints a new key.
   */
  private idempotencyKeyFor(identity: string): string {
    if (this.lastIdempotencyIdentity !== identity) {
      this.lastIdempotencyIdentity = identity;
      this.lastIdempotencyKey = `chk_${stableCheckoutHash(identity)}`;
    }
    return this.lastIdempotencyKey as string;
  }

  // -- Preflight -------------------------------------------------------

  /**
   * Repository-owned checkout preflight. The frontend gets a single
   * boolean + a list of user-facing issues; backends can extend this
   * later without any component-level changes.
   */
  async validateForPayment(): Promise<ApiResult<PaymentPreflight>> {
    const cart = useCartStore.getState();
    const sel = useStoreSelection.getState();
    const auth = useAuthStore.getState();
    const address = selectSelectedAddress(useAddressStore.getState());

    const issues: PaymentPreflight["issues"] = [];

    if (cart.lines.length === 0) {
      issues.push({ code: "cart_empty", message: "Your cart is empty." });
    }
    if (!sel.activeStore) {
      issues.push({ code: "no_store", message: "Choose a store to continue." });
    }
    if (!sel.fulfillment) {
      issues.push({
        code: "no_fulfillment",
        message: "Choose a fulfillment method.",
      });
    }
    if (sel.fulfillment === "delivery" && !address) {
      issues.push({
        code: "no_address",
        message: "Add a delivery address to continue.",
      });
    }
    // CUS-02: delivery geofence. checkout.tsx has always blocked out-of-range
    // pins before placing an order, but the payment preflight (reachable by
    // deep-link / browser history straight to /payment) only checked that an
    // address EXISTED, so a pin hundreds of km away could be paid for and
    // dispatched. Same validator as checkout: per-store `deliveryRadiusKm`,
    // falling back to DEFAULT_DELIVERY_RADIUS_KM. Unknown coordinates stay
    // fail-open (documented isStoreInDeliveryArea semantics) — the existing
    // missing-pin gate on checkout is what blocks those.
    if (sel.fulfillment === "delivery" && address && sel.activeStore) {
      const lat = Number(address.lat);
      const lng = Number(address.lng);
      const storeLat = Number(sel.activeStore.lat);
      const storeLng = Number(sel.activeStore.lng);
      if (
        [lat, lng, storeLat, storeLng].every(Number.isFinite) &&
        !isStoreInDeliveryArea(sel.activeStore, lat, lng)
      ) {
        const radiusKm = sel.activeStore.deliveryRadiusKm ?? DEFAULT_DELIVERY_RADIUS_KM;
        const distanceKm = getDeliveryDistanceKm(sel.activeStore, lat, lng);
        issues.push({
          code: "out_of_range",
          message:
            `This address is ${distanceKm.toFixed(1)} km from the store — outside our ` +
            `${radiusKm} km delivery area. Switch to Takeaway or pick a nearer store.`,
        });
      }
    }
    if (!selectIsAuthenticated(auth)) {
      issues.push({
        code: "not_authenticated",
        message: "Sign in to complete your payment.",
      });
    }
    // Min-order gate: the pricing code exists but was never enforced
    // pre-gateway. Block here with the shortfall, not at the gateway.
    if (sel.activeStore && cart.lines.length > 0) {
      const totalsRes = await cartRepository.calculateTotals();
      if (totalsRes.success) {
        const check = checkMinimumOrder(
          totalsRes.data.subtotal,
          sel.fulfillment,
          sel.activeStore.pricing?.minOrderAmount,
        );
        if (!check.met) {
          issues.push({
            code: "min_order",
            message: minOrderShortfallMessage(check),
          });
        }
      }
    }
    // Closed-store gate: never open the gateway for a closed store.
    if (sel.activeStore && sel.activeStore.isOpen === false) {
      issues.push({
        code: "closed_store",
        message: "This store is currently closed. Try again during opening hours.",
      });
    }

    if (issues.length === 0) {
      const cartCheck = await cartRepository.validateCart();
      if (!cartCheck.success || !cartCheck.data.valid) {
        issues.push({
          code: "cart_invalid",
          message: cartCheck.success
            ? (cartCheck.data.issues[0]?.message ?? "Some items are no longer available.")
            : cartCheck.error.message,
        });
      }
    }

    return ok({ valid: issues.length === 0, issues });
  }

  // -- Order lifecycle -------------------------------------------------

  async createPaymentOrder(opts?: {
    loyaltyPointsToRedeem?: number;
    internalOrderId?: string;
    /**
     * R8: the server courier quote this checkout was priced from. Callers pass
     * the live quote; when omitted the repository reads the current ready quote
     * (delivery only) so a screen cannot accidentally send a payment without it.
     */
    deliveryQuoteId?: string;
    /**
     * CUS-16: finish paying for an order that already exists (created before
     * Razorpay opened, then abandoned). The server asserts that doc is unpaid
     * and owned by this customer; the client must NOT create another order.
     */
    resumeOrderId?: string;
    /**
     * CUS-16 follow-up: the ORDER DOCUMENT being resumed. When present the
     * attempt is priced from that document — its store, fulfillment, items,
     * total and address — and NOT from the cart, which is normally empty by
     * the time a customer returns to an unpaid order. Nothing is written.
     */
    resumeOrder?: Order;
  }): Promise<ApiResult<PaymentOrder>> {
    ensurePaymentIdentitySubscription();
    const uid = currentAuthUid();
    const startedEpoch = paymentAuthEpoch;
    const startedIdentityEpoch = readPaymentIdentityEpoch();
    const authChanged = () => {
      const liveIdentityEpoch = readPaymentIdentityEpoch();
      const identityChanged =
        startedIdentityEpoch !== undefined && liveIdentityEpoch !== startedIdentityEpoch;
      if (currentAuthUid() === uid && paymentAuthEpoch === startedEpoch && !identityChanged) {
        return null;
      }
      return fail("AUTH_CHANGED", AUTH_CHANGED_MESSAGE, false);
    };
    const createdCheckout = this.readCreatedCheckout(uid);
    // A FINALIZED paid-basket guard only blocks while the live cart is still
    // that paid basket. Cleared/changed cart releases it; a resume stays
    // fail-closed under the unresolved-record rule below.
    if (!opts?.resumeOrderId && typeof useCartStore.getState === "function") {
      const cartNow = useCartStore.getState();
      releaseStalePaidBasketGuard(
        uid,
        computeBasketHash(cartNow.lines, cartNow.promo?.code ?? null),
        isBasketEmpty(cartNow.lines),
      );
    }
    const pendingRecon = loadPaymentReconciliation(uid);
    if (pendingRecon || usePaymentStore.getState().reconciliationPending) {
      return fail(
        "PAYMENT_RECONCILIATION_PENDING",
        "Payment already received — order sync pending. Do not pay again.",
        false,
      );
    }
    const resumeOrder = opts?.resumeOrder ?? null;
    const resume = resumeContextFromOrder(resumeOrder);
    // Resuming is priced from the order document; a cart read would bill ₹0
    // (empty cart) or, worse, a different basket than the one on file.
    const totalsRes: ApiResult<CartTotals> = resume
      ? ok(resume.totals)
      : await cartRepository.calculateTotals();
    const authChangedAfterTotals = authChanged();
    if (authChangedAfterTotals) return authChangedAfterTotals;
    if (!totalsRes.success) return totalsRes;

    // The checkout store is captured BEFORE `sel` is narrowed to the resumed
    // order's store. Only a branch from that same outlet may be reused below.
    const checkoutSelection = useStoreSelection.getState();
    const checkoutStoreId = checkoutSelection.activeStore?.id ?? null;
    const sel = resume
      ? {
          activeStore: resume.store,
          fulfillment: resume.fulfillment,
        }
      : checkoutSelection;
    if (!sel.activeStore || !sel.fulfillment) {
      return fail("MISSING_CONTEXT", "Store and fulfillment method are required.");
    }

    const cart = resume ? resume.cart : useCartStore.getState();
    const auth = useAuthStore.getState();
    const address = resume ? resume.address : selectSelectedAddress(useAddressStore.getState());
    const checkout = useCheckoutStore.getState();
    // R8/D1: the delivery fee is server-quoted and the payment create binds to
    // that exact quote. Resolved ONCE here — before any reuse decision — so the
    // cached gateway order and the create call can never disagree about which
    // quote they belong to. Off-delivery there is no quote id at all.
    // Single quote source: the ready quote in the checkout store is the one
    // `calculateTotals` priced this attempt from. A caller-supplied id captured
    // earlier can be stale by the time this runs (fees refresh between the
    // caller's read and this read), which would bind an amount priced from one
    // quote to a different quote id. The ready quote therefore wins; the
    // caller argument is only a fallback when the store holds no ready quote.
    // F4 — accept a ready quote only under the SAME predicate cartBillView uses:
    // ready AND for this order type AND usable (non-expired). Previously a
    // `status === "ready"` check alone bound an expired delivery quote id to the
    // payment create, unlike the cart's bill.
    // P3-3: AND priced for THIS store. The fees state is global to the checkout
    // store while a resume narrows `sel` to the ORDER's outlet, so a quote left
    // over from the store being browsed before the resume would otherwise bind
    // its courier fare/quote id to a different outlet's payment (and re-price
    // the resumed total from it below).
    const heldFees = checkout.checkoutFees;
    const heldQuoteIsForThisStore =
      heldFees.status === "ready" && (!heldFees.storeId || heldFees.storeId === sel.activeStore.id);
    const readyQuote =
      heldQuoteIsForThisStore &&
      heldFees.orderType === sel.fulfillment &&
      isCheckoutFeesUsable(heldFees)
        ? heldFees
        : null;
    const readyQuoteId = readyQuote ? (readyQuote.deliveryQuoteId ?? undefined) : undefined;
    // The caller's captured id is never a fallback. It can be a quote the
    // repository just rejected (other store/expired) or one that expired while
    // totals were being re-read; the only trusted source is the live ready
    // quote for THIS store and order type.
    const callerQuoteId = undefined;
    const deliveryQuoteId =
      sel.fulfillment === "delivery" ? (readyQuoteId ?? callerQuoteId) : undefined;
    // Amount source: a resumed attempt is priced from its order document, but
    // the screen displays (and the server will charge) the LIVE ready-quote
    // fees — `resumeDisplayTotals` applies exactly that substitution. Sending
    // the stored totals instead bound the old fare to the new quote. Only a
    // store-matching quote may move the bill.
    const effectiveTotals = resume
      ? resumeDisplayTotals(resume.totals, readyQuote ?? { status: "idle" }, sel.fulfillment)
      : totalsRes.data;
    // D31–D33: loyalty redemption is not offered to customers any more. The
    // transport pins 0 unconditionally — an explicit caller argument, a legacy
    // persisted value, or a deep link without the cart cannot redeem points.
    void opts?.loyaltyPointsToRedeem;
    const loyaltyPointsToRedeem = 0;
    // Owner decision 2026-11-25 (#1): no tip is charged, so none is part of the
    // checkout identity either. The field stays in the snapshot shape at 0 so a
    // legacy reader cannot see a stale amount.
    const tipAmount = 0;

    const checkoutSnapshot = {
      store: toStoreSnapshot(sel.activeStore),
      fulfillment: sel.fulfillment,
      items: cart.lines.map((l) => ({
        id: l.productId,
        productId: l.productId,
        price: l.unitPrice,
        unitPrice: l.unitPrice,
        name: l.name,
        quantity: l.quantity,
        customizations: l.customizations,
      })),
      totals: effectiveTotals,
      promo: cart.promo,
      address: address
        ? {
            label: address.label,
            contactName: address.contactName || auth.user?.name || "",
            contactPhone: address.contactPhone || auth.user?.phone || "",
            line1: address.line1,
            line2: address.line2,
            city: address.city,
            state: address.state || "",
            pincode: address.pincode,
          }
        : null,
      notes: checkout.orderNotes,
      fulfillmentInstructions:
        sel.fulfillment === "delivery"
          ? checkout.deliveryInstructions
          : sel.fulfillment === "takeaway"
            ? checkout.pickupInstructions
            : checkout.diningNotes,
      userId: auth.user?.id,
      tipAmount,
      loyaltyPointsToRedeem,
    };

    // Checkout fingerprint: identifies "this attempt" — same store, same
    // fulfillment (mode), same drop pin/address, same cart lines/prices, same
    // promo/loyalty/tip. Computed BEFORE anything is created so a re-entry can
    // recognise the checkout it already persisted (CUS-09).
    // Server reprices authoritatively from items + store pricing; the client
    // amount below is display-only.
    // CUS-16: a resumed attempt is identified by the ORDER id too. Two
    // different unpaid orders can carry the same basket, and the server binds
    // an idempotency key to one order (a live intent for another is refused);
    // the key must therefore never be shared across orders.
    //
    // D1: the mode and the delivery DROP ADDRESS are part of the identity. A
    // takeaway order must never reuse the pending delivery document (which
    // carries the old mode + address), and a changed address is a different
    // delivery even when the map pin is identical (a moved flat/floor or a new
    // contact at the same building). The identity therefore binds the ACTUAL
    // address snapshot the order is created from — every field the document
    // carries — plus the coordinates, which the snapshot omits. Off-delivery
    // there is no address context: an unused selected address must not
    // invalidate a takeaway checkout.
    const snapshotAddress = checkoutSnapshot.address;
    const contextAddressKey =
      sel.fulfillment === "delivery" && snapshotAddress
        ? [
            snapshotAddress.label,
            snapshotAddress.contactName,
            snapshotAddress.contactPhone,
            snapshotAddress.line1,
            snapshotAddress.line2 ?? null,
            snapshotAddress.city,
            snapshotAddress.state,
            snapshotAddress.pincode,
            address?.lat ?? null,
            address?.lng ?? null,
          ]
        : null;
    // Resume re-quote identity (P2): a resumed order is re-priced on screen
    // from the LIVE quote (`resumeDisplayTotals`), but its stored totals and
    // internal id never change — so without the quote in the identity, a
    // re-quoted resume re-sent the SAME idempotency key and the server
    // answered the OLD intent (old amount) before validating the new quote,
    // while the screen showed the new fare. Binding the resolved quote id +
    // fee here makes a changed re-quote mint a fresh key (fresh server
    // attempt on the same document); an unchanged retry keeps the same key.
    const isResumeAttempt = Boolean(opts?.resumeOrderId?.trim() || resume);
    const resumedQuoteKey = isResumeAttempt
      ? [
          deliveryQuoteId ?? null,
          sel.fulfillment === "delivery" && readyQuote
            ? readyQuote.deliveryFee
            : effectiveTotals.deliveryFee,
          effectiveTotals.grandTotal,
        ]
      : null;
    const fingerprint = JSON.stringify([
      opts?.resumeOrderId?.trim() || null,
      resumedQuoteKey,
      // D1 for EVERY attempt, not just resumes: the quote is part of checkout
      // identity. The same-instance `recorded.deliveryQuoteId` check cannot
      // see a re-quote after a reload (no recorded checkout) or when the
      // document id is reused, and the idempotency key is derived from this
      // fingerprint — excluding the quote would re-derive the OLD key and the
      // server would answer the old intent before validating the new quote.
      sel.fulfillment === "delivery" ? (deliveryQuoteId ?? null) : null,
      sel.activeStore.id,
      sel.fulfillment,
      contextAddressKey,
      cart.lines.map((l) => [
        l.productId,
        l.quantity,
        l.unitPrice,
        // Customizations/modifiers can change price or the food itself, and a
        // line note is a kitchen instruction. Two baskets that differ here are
        // NOT the same checkout, so a cached gateway order must not be reused.
        l.customizations ?? null,
        l.modifiers ?? null,
        l.notes ?? null,
      ]),
      cart.promo?.code || null,
      loyaltyPointsToRedeem || 0,
      tipAmount || 0,
      // Everything else the order document carries: kitchen notes, mode-specific
      // instructions, the dine-in table and the WhatsApp consent stamp.
      checkoutSnapshot.notes,
      checkoutSnapshot.fulfillmentInstructions,
      checkout.tableNumber,
      checkout.whatsappOptIn,
      checkout.whatsappOptInAt,
    ]);

    const requestedInternalId =
      opts?.internalOrderId ?? usePaymentStore.getState().internalOrderId ?? null;
    const recorded =
      createdCheckout &&
      createdCheckout.fingerprint === fingerprint &&
      requestedInternalId === createdCheckout.internalOrderId
        ? createdCheckout
        : null;

    // D1: a gateway order already minted for this checkout may only be reused
    // while it is still bound to the SAME delivery quote. The server's
    // idempotency map answers BEFORE it validates the quote
    // (`razorpay.service.ts`: reuse intent → verify order/cart/availability →
    // *then* quote), so re-sending the old key after a re-quote would hand back
    // the OLD gateway order and amount — that is, relabel a stale payable order
    // as the new fare. Never that.
    const quoteChanged = !!recorded && recorded.deliveryQuoteId !== (deliveryQuoteId ?? null);
    // A re-quote AFTER a live gateway order therefore needs a NEW idempotent
    // attempt: a fresh key (the old key still resolves to the old intent) bound
    // to a fresh pending document (the old one describes the previous fare and
    // cannot be rewritten — firestore.rules allow create only). The previous
    // document and gateway order are left untouched for the server to expire.
    // A pending server draft also owns its original quote. Before replacing
    // it, the repository must obtain server proof that it can be retired.
    const requiresFreshAttempt = !opts?.resumeOrderId && quoteChanged;

    // D1: the requested id may belong to the document of a DIFFERENT checkout
    // (mode switched delivery→takeaway, the drop pin moved, the basket
    // changed) or to the previous fare after a re-quote. Adopting it would bind
    // the new order to a document that still describes the old one — and
    // `firestore.rules` refuse to rewrite it. Such an id is not reusable: a
    // fresh pending document is created and the old one is left untouched for
    // the server to expire.
    const requestedIdBelongsToOtherCheckout =
      requestedInternalId !== null &&
      createdCheckout !== null &&
      createdCheckout.fingerprint !== fingerprint &&
      requestedInternalId === createdCheckout.internalOrderId;
    const adoptableInternalId =
      requiresFreshAttempt || requestedIdBelongsToOtherCheckout ? null : requestedInternalId;

    // A gateway order already minted for this exact checkout is reused as-is:
    // exactly ONE Razorpay order per attempt, on the server's own amount, and
    // no second order write or network round-trip.
    // A DISCOUNTED cached gateway order is never handed back locally: only the
    // server can verify its slot in a transaction, so the retry goes through
    // createPaymentOrder. Non-discounted orders keep the one-call cache.
    // The discount marker is the NORMALIZED `pricing.discount` the transport
    // now carries through (it previously dropped `pricing`, so this guard
    // never fired). A coupon code on the checkout also forces the server
    // round-trip, so a legacy response without pricing cannot bypass it.
    const cachedDiscount = recorded?.gatewayOrder?.pricing?.discount ?? 0;
    const isDiscountedCachedOrder = cachedDiscount > 0 || Boolean(cart.promo?.code?.trim());
    if (
      !opts?.resumeOrderId &&
      recorded?.gatewayOrder &&
      !quoteChanged &&
      !isDiscountedCachedOrder
    ) {
      const authChangedBeforeReplay = authChanged();
      if (authChangedBeforeReplay) return authChangedBeforeReplay;
      usePaymentStore.getState().setInternalOrderId(recorded.internalOrderId);
      usePaymentStore
        .getState()
        .setGatewayOrderId(
          recorded.gatewayOrder.razorpayOrderId ?? recorded.gatewayOrder.orderId ?? null,
        );
      return ok(recorded.gatewayOrder);
    }
    // Keep the document and idempotency key, but reauthorize a discounted
    // gateway order server-side on every retry (coupon slot and storefront).

    // The server validates the basket, store and prices from `checkoutSnapshot`;
    // there is no client-minted checkout TOKEN in the contract (the old random
    // `chk_<random>` checkout token was a fabricated security artifact the
    // backend never read). The deterministic `idempotencyKey` sent below is a
    // different field: the server's replay key for this attempt.

    // PAYMENTS_CONTRACT_SPEC §3: an internal `orders/{id}` doc MUST exist
    // before the gateway opens, so Razorpay binds to a real, unpaid server
    // draft. No caller can open the gateway without that binding. The id lives
    // in the payment store so retries reuse the SAME draft.
    //
    // The branch link is server-owned and is resolved ONCE here, before the
    // draft is created, so the draft and the gateway order can never carry
    // different branches:
    //  1. a resumed attempt uses the ORDER's server-written branchId — but
    //     ONLY when the ORDER's store is the CHECKOUT store captured above,
    //     before `sel` was narrowed to the order. Pairing store B with store
    //     A's branch would price/route against the wrong outlet;
    //  2. otherwise the branch recorded on the ready fee quote this attempt
    //     is priced from (a branchless quote stays branchless);
    //  3. otherwise checkout-config for the store this attempt is priced for
    //     (`sel.activeStore` — the order's store on a resume).
    // When none states one (endpoint briefly down, outlet unlinked), omit it
    // and let the server resolve the branch from storeId — never invent one.
    const resumeBranchId = resume && resume.store.id === checkoutStoreId ? resume.branchId : null;
    const quotedBranchId = branchIdForQuotedFees(checkout.checkoutFees, sel.activeStore.id);
    const branchId =
      resumeBranchId ??
      (quotedBranchId !== undefined
        ? quotedBranchId
        : await outletConfigService.resolveBranchId(sel.activeStore.id)) ??
      undefined;
    const authChangedAfterBranch = authChanged();
    if (authChangedAfterBranch) return authChangedAfterBranch;

    // CUS-09: when this checkout's draft/gateway pair already exists, reuse it.
    let internalOrderId: string;
    const resumeOrderId = opts?.resumeOrderId?.trim() || null;
    if (resumeOrderId) {
      // Resuming an abandoned unpaid server draft: bind the gateway order to
      // that existing id and never create a second order.
      const authChangedBeforeResume = authChanged();
      if (authChangedBeforeResume) return authChangedBeforeResume;
      internalOrderId = resumeOrderId;
      usePaymentStore.getState().setInternalOrderId(resumeOrderId);
    } else if (recorded && !requiresFreshAttempt) {
      const authChangedBeforeReuse = authChanged();
      if (authChangedBeforeReuse) return authChangedBeforeReuse;
      internalOrderId = recorded.internalOrderId;
    } else {
      const authChangedBeforeDraft = authChanged();
      if (authChangedBeforeDraft) return authChangedBeforeDraft;
      const pending = await orderRepository.createOnlineDraft({
        // D1: a requested id that belongs to another checkout's document is
        // never adopted — that doc still describes the old mode/address.
        orderId: adoptableInternalId ?? undefined,
        deliveryQuoteId,
        // The same bound branch the gateway order below will carry.
        branchId: branchId ?? null,
      });
      // Account switched while the draft write was in flight: never record or
      // adopt that draft under the new identity.
      const authChangedAfterDraft = authChanged();
      if (authChangedAfterDraft) return authChangedAfterDraft;
      if (!pending.success) return pending;
      internalOrderId = pending.data.id;
      this.recordCreatedCheckout(
        {
          fingerprint,
          deliveryQuoteId: deliveryQuoteId ?? null,
          internalOrderId,
          gatewayOrder: null,
        },
        uid,
      );
    }
    const authChangedBeforeIdBind = authChanged();
    if (authChangedBeforeIdBind) return authChangedBeforeIdBind;
    usePaymentStore.getState().setInternalOrderId(internalOrderId);

    const authChangedBeforeGateway = authChanged();
    if (authChangedBeforeGateway) return authChangedBeforeGateway;
    const orderRes = await this.service.createOrder(
      {
        amount: effectiveTotals.grandTotal,
        currency: "INR",
        receipt: `rcpt_${Date.now()}`,
        storeId: sel.activeStore.id,
        // PAYMENTS_CONTRACT_SPEC §1: `orderType` is canonical (server enum is
        // delivery | takeaway | dinein — the app's Fulfillment maps 1:1).
        // `fulfillment` stays as the legacy alias for pre-contract servers.
        orderType: sel.fulfillment,
        fulfillment: sel.fulfillment,
        // PAYMENTS_CONTRACT_SPEC §1/§3: the internal order id above, so the
        // server can refuse to charge for an already-paid or foreign order.
        orderId: internalOrderId,
        branchId,
        items: cart.lines.map((l) => ({
          id: l.productId,
          productId: l.productId,
          price: l.unitPrice,
          unitPrice: l.unitPrice,
          name: l.name,
          quantity: l.quantity,
          customizations: l.customizations,
          modifiers: l.modifiers,
        })),
        couponCode: cart.promo?.code,
        loyaltyPointsToRedeem,
        // Owner decision 2026-11-25 (#1): the tip is hidden at launch. The gateway
        // order is minted server-side without a tip, so sending one here only
        // guaranteed a bogus "your total changed" dialog. Never sent.
        deliveryQuoteId,
        // D1: the idempotency key is derived from the checkout identity PLUS the
        // document this attempt is bound to, resolved AFTER the document exists.
        //   - a re-quote after a live gateway order mints a NEW document, so the
        //     key changes and the server cannot answer from the old intent
        //     (it resolves a known key BEFORE it validates the quote);
        //   - a 409 reprice on the SAME document, and any unchanged retry of a
        //     failed/ambiguous gateway call, keep the SAME key — including when
        //     the retry now sees `gatewayOrder: null` and no longer looks like a
        //     "fresh attempt".
        idempotencyKey: this.idempotencyKeyFor(JSON.stringify([fingerprint, internalOrderId])),
        checkoutSnapshot,
      },
      { expectedUid: uid ?? undefined },
    );
    // Account switched while the gateway call was in flight: never bind its
    // order id into the new account's store or replay cache.
    const authChangedAfterGateway = authChanged();
    if (authChangedAfterGateway) return authChangedAfterGateway;
    if (orderRes.success) {
      // The server draft and gateway intent are now durably bound. The local
      // replay record can be dropped; an unpaid order remains resumable by id.
      orderRepository.clearPendingOnlineOrder?.(internalOrderId);
      // Bind the gateway order to the pending internal order in one place so
      // verification can require the same gateway order (A3).
      usePaymentStore
        .getState()
        .setGatewayOrderId(orderRes.data.razorpayOrderId ?? orderRes.data.orderId ?? null);
      // Record the gateway order against the checkout that already owns the
      // internal document, so a retry reuses this SAME payable order (CUS-09)
      // — but only while it is still bound to the same delivery quote (D1).
      this.recordCreatedCheckout(
        {
          fingerprint,
          deliveryQuoteId: deliveryQuoteId ?? null,
          internalOrderId,
          gatewayOrder: orderRes.data,
        },
        uid,
      );
    } else {
      // Flip the pending internal order to failed ONLY when the failure is
      // provably pre-gateway: `INVALID_AMOUNT` is refused by the transport
      // before any HTTP request, and no gateway order is bound to this
      // checkout. Every transport/HTTP failure may have minted the gateway
      // order (the idempotent 503-retry path exists for exactly that) and an
      // earlier attempt may already have captured — marking failed there
      // poisons the local order while the server keeps it pending (A08 B2),
      // so those stay untouched and honest (`paymentStatus: pending`) for the
      // server-owned `payment.failed` webhook to resolve.
      const provenPreflight =
        orderRes.error.code === "INVALID_AMOUNT" && !usePaymentStore.getState().gatewayOrderId;
      if (provenPreflight) {
        const authChangedBeforeMark = authChanged();
        if (authChangedBeforeMark) return authChangedBeforeMark;
        await orderRepository.markPaymentFailed(internalOrderId).catch(() => undefined);
        const authChangedAfterMark = authChanged();
        if (authChangedAfterMark) return authChangedAfterMark;
      } else {
        logger.warn("payments.create_order_failed_unproven_noncapture", {
          code: orderRes.error.code,
          internalOrderId,
        });
      }
    }
    return orderRes;
  }

  async verifyPayment(result: PaymentResult): Promise<ApiResult<PaymentVerification>> {
    // checkout opens the gateway without stamping the pending internal order
    // id onto `PaymentResult`. Attach it centrally here (from the payment
    // store) so verification always binds to the internal order instead of
    // the gateway id — but ONLY while store.gatewayOrderId still names this
    // gateway order. After a draft is superseded (store.gatewayOrderId moved
    // on), never stamp the NEW checkout's internal id onto the OLD gateway
    // payment: post `result` as-is so the server resolves the internal order
    // from the verified payment intent for `razorpayOrderId`.
    const uid = currentAuthUid() ?? undefined;
    const store = usePaymentStore.getState();
    const gatewayBound = !store.gatewayOrderId || store.gatewayOrderId === result.orderId;
    const explicitInternal =
      typeof result.internalOrderId === "string" && result.internalOrderId.trim()
        ? result.internalOrderId
        : undefined;
    const pendingInternal =
      explicitInternal || !gatewayBound ? undefined : (store.internalOrderId ?? undefined);
    const enriched: PaymentResult =
      result.internalOrderId || !pendingInternal
        ? result
        : { ...result, internalOrderId: pendingInternal };

    // Mirrors what `paymentsService.verify` is able to put in its `orderId` slot.
    const sentInternal = gatewayBound
      ? (explicitInternal ?? store.internalOrderId ?? undefined)
      : undefined;
    const res = uid
      ? await this.service.verify(enriched, { expectedUid: uid })
      : await this.service.verify(enriched);
    if (!res.success || res.data.verified || sentInternal) return res;

    // F3: with no internal id sent, `paymentsService` posts `orderId` = gateway
    // id AND checks `confirmedOrderId === result.orderId` (the gateway id).
    // Once the server resolves the real internal order from the verified
    // intent, that string comparison fails even on a proven server capture.
    // Recover ONLY this gateway-id-vs-internal-id mismatch (non-empty internal
    // `confirmedOrderId` distinct from the gateway id, matching payment id);
    // never override an explicit internal order id or a failed server verify.
    const confirmedId = res.data.confirmedOrderId;
    const paymentMatches = !res.data.paymentId || res.data.paymentId === result.paymentId;
    const explicitMatches = explicitInternal ? confirmedId === explicitInternal : true;
    if (
      paymentMatches &&
      explicitMatches &&
      typeof confirmedId === "string" &&
      confirmedId.trim().length > 0 &&
      confirmedId !== result.orderId
    ) {
      // Note: `paymentsService` already withheld `deliveryOtp`/`transfer` when its
      // local flag was false; callers consume `verified` + `confirmedOrderId`
      // (resolveVerifyOutcome / finalizePaidOrder / deliveryCodeService), never
      // `PaymentVerification.deliveryOtp`. Those fields are outside this file.
      return ok({ ...res.data, confirmedOrderId: confirmedId, verified: true });
    }
    return res;
  }

  // -- Gateway-return recovery (reload safety) --------------------------
  //
  // The Razorpay callback result (payment id + signature) lives in memory
  // only. A reload between the gateway returning and verification settling
  // would lose it, leaving the screen unable to prove the payment either way.
  // Persist it uid-scoped BEFORE verifying, so a reload on the payment route
  // can re-run the SERVER verification with the exact same proof. The record
  // is cleared only after a verified outcome has been applied (or a
  // server-proven non-capture), never on a failed/unverified one — a failed
  // re-verification keeps the recovery ids for support.

  persistPendingGatewayResult(
    uid: string | null | undefined,
    result: PaymentResult,
    basketHash?: string | null,
  ): void {
    persistPendingGatewayResult(uid, result, basketHash);
  }

  loadPendingGatewayResult(uid: string | null | undefined): PendingGatewayReturn | null {
    return loadPendingGatewayResult(uid);
  }

  clearPendingGatewayResult(uid: string | null | undefined): void {
    clearPendingGatewayResult(uid);
  }

  /**
   * Re-run the server-side verification for a gateway return that a reload
   * interrupted. Fails closed when no pending result survives: callers must
   * keep the reconciliation guard and offer support, never clear the guard
   * or show success on the strength of local state alone.
   */
  async reverifyPendingGatewayReturn(
    uid: string | null | undefined,
  ): Promise<ApiResult<PaymentVerification>> {
    const pending = loadPendingGatewayResult(uid);
    if (!pending) {
      return fail("NO_PENDING_GATEWAY_RETURN", "No interrupted payment to re-verify.", false);
    }
    return this.verifyPayment({
      orderId: pending.orderId,
      paymentId: pending.paymentId,
      signature: pending.signature,
      method: pending.method,
      internalOrderId: pending.internalOrderId ?? undefined,
    });
  }

  cancelPayment(orderId: string): Promise<ApiResult<null>> {
    return this.service.cancel(orderId);
  }

  /**
   * Retry mirrors createPaymentOrder — the backend will decide whether
   * to reuse the existing gateway order or mint a new one.
   */
  retryPayment(): Promise<ApiResult<PaymentOrder>> {
    return this.createPaymentOrder();
  }

  getPaymentStatus(orderId: string): Promise<ApiResult<PaymentStatus>> {
    return this.service.getStatus(orderId);
  }
}

export const paymentRepository = new PaymentRepository();

// Reset every repository's cached checkout binding on any auth identity
// boundary (login, logout, account switch, same-uid re-login). The epoch also
// fences in-flight calls that straddle the change.
onAuthUidChange((uid) => {
  if (lastPaymentAuthUid === undefined) {
    lastPaymentAuthUid = uid;
    return;
  }
  if (uid === lastPaymentAuthUid) return;
  lastPaymentAuthUid = uid;
  paymentAuthEpoch += 1;
  for (const repo of activePaymentRepositories) repo.resetAuthScope();
});

// Same-uid re-login does not emit an onAuthUidChange event, but authStore's
// verifyOtp/logout/expiry paths advance `currentIdentityEpoch()`. Start this
// subscription lazily on the first checkout request (never at module import:
// hermetic mocks may omit the accessor/subscribe and may initialize their
// fixture after imports) and react to epoch changes so ephemeral payment ids
// and cached checkout bindings from the pre-relogin session are cleared.
let lastPaymentIdentityEpoch: number | undefined;
let paymentIdentitySubscriptionStarted = false;
function ensurePaymentIdentitySubscription(): void {
  if (paymentIdentitySubscriptionStarted) return;
  const store = useAuthStore as unknown as { subscribe?: (listener: () => void) => unknown };
  if (typeof store?.subscribe !== "function") return;
  paymentIdentitySubscriptionStarted = true;
  lastPaymentIdentityEpoch = readPaymentIdentityEpoch();
  try {
    store.subscribe(() => {
      const epoch = readPaymentIdentityEpoch();
      if (epoch === undefined) return;
      if (lastPaymentIdentityEpoch === undefined) {
        lastPaymentIdentityEpoch = epoch;
        return;
      }
      if (epoch === lastPaymentIdentityEpoch) return;
      lastPaymentIdentityEpoch = epoch;
      paymentAuthEpoch += 1;
      for (const repo of activePaymentRepositories) repo.resetAuthScope();
      usePaymentStore.getState().reset();
      // Same-uid re-login does not fire paymentStore's own uid listener, so
      // restore the durable reconciliation guard/panel that reset() just
      // dropped. For a uid switch this re-hydrates the NEW account only.
      hydratePaymentReconciliation(currentAuthUid());
    });
  } catch {
    paymentIdentitySubscriptionStarted = false;
  }
}

/** A gateway callback result persisted across a reload until verified. */
export interface PendingGatewayReturn {
  /** Razorpay gateway order id (`order_XXXX`). */
  orderId: string;
  paymentId: string;
  signature: string;
  method: PaymentResult["method"];
  /** Internal `orders/{id}` the gateway order was bound to, when known. */
  internalOrderId: string | null;
  /** Hash of the basket paid for — scopes the durable guard after reload. */
  basketHash?: string | null;
  createdAt: number;
}

function pendingGatewayKey(uid: string): string {
  // localStorage, uid-scoped — same lifetime as the reconciliation record:
  // an interrupted payment must still be re-verifiable after a reload.
  return `burgonomics:payment_gateway_return:${uid}`;
}

export function persistPendingGatewayResult(
  uid: string | null | undefined,
  result: PaymentResult,
  basketHash?: string | null,
): void {
  if (!uid || typeof localStorage === "undefined") return;
  if (!result?.orderId || !result?.paymentId || !result?.signature) return;
  try {
    const record: PendingGatewayReturn = {
      orderId: result.orderId,
      paymentId: result.paymentId,
      signature: result.signature,
      method: result.method,
      internalOrderId: result.internalOrderId ?? null,
      basketHash: basketHash ?? null,
      createdAt: Date.now(),
    };
    localStorage.setItem(pendingGatewayKey(uid), JSON.stringify(record));
  } catch {
    // Storage unavailable: the in-memory callback still verifies this tab;
    // a reload then falls back to the reconciliation guard + support.
  }
}

export function loadPendingGatewayResult(
  uid: string | null | undefined,
): PendingGatewayReturn | null {
  if (!uid || typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(pendingGatewayKey(uid));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingGatewayReturn>;
    if (
      typeof parsed?.orderId !== "string" ||
      typeof parsed.paymentId !== "string" ||
      typeof parsed.signature !== "string" ||
      !parsed.orderId ||
      !parsed.paymentId ||
      !parsed.signature
    ) {
      return null;
    }
    return {
      orderId: parsed.orderId,
      paymentId: parsed.paymentId,
      signature: parsed.signature,
      method: (parsed.method ?? "online") as PaymentResult["method"],
      internalOrderId: typeof parsed.internalOrderId === "string" ? parsed.internalOrderId : null,
      basketHash: typeof parsed.basketHash === "string" ? parsed.basketHash : null,
      createdAt: typeof parsed.createdAt === "number" ? parsed.createdAt : 0,
    };
  } catch {
    return null;
  }
}

export function clearPendingGatewayResult(uid: string | null | undefined): void {
  if (!uid || typeof localStorage === "undefined") return;
  try {
    localStorage.removeItem(pendingGatewayKey(uid));
  } catch {
    // ignore
  }
}
