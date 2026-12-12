/**
 * PaymentRepository — the single entry point the UI uses for anything
 * payment-related. Wraps `paymentsService` (transport) and adapts the
 * response envelope into stable shapes.
 *
 * Future backend wiring: replace the injected `service` with an
 * httpClient-backed implementation. Method signatures and returns
 * (ApiResult<T>) MUST stay identical so no screen changes are needed.
 *
 *   POST   /v1/payments/orders          → createOrder
 *   POST   /v1/payments/verify          → verifyPayment
 *   POST   /v1/payments/:id/cancel      → cancelPayment
 *   POST   /v1/payments/:id/retry       → retryPayment
 *   GET    /v1/payments/:id             → getPaymentStatus
 *   POST   /v1/payments/preflight       → validateForPayment
 */
import type { ApiResult } from "@/core/network/http";
import { fail, ok } from "@/core/network/http";
import { logger } from "@/core/logging/logger";
import type { CartTotals } from "@/features/cart/models";

/**
 * Cryptographically random id for a replay-safety key. `Math.random()` is
 * predictable and must never mint an idempotency key; if no secure source
 * exists, fail loudly rather than issue a guessable one.
 */
function randomId(): string {
  const webCrypto = globalThis.crypto;
  if (typeof webCrypto?.randomUUID === "function") return webCrypto.randomUUID();
  if (typeof webCrypto?.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    webCrypto.getRandomValues(bytes);
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  }
  throw new Error("Secure randomness is unavailable — refusing to mint a payment idempotency key.");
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
import { useAuthStore, selectIsAuthenticated } from "@/features/auth/state/authStore";
import { useAddressStore, selectSelectedAddress } from "@/features/addresses";

import { useCheckoutStore } from "@/features/checkout/state/checkoutStore";
import { orderRepository } from "@/features/orders/repositories/OrderRepository";
import { usePaymentStore, loadPaymentReconciliation } from "@/features/payments/state/paymentStore";
import { toStoreSnapshot, type Order } from "@/features/orders/models";
import { resumeContextFromOrder } from "@/features/payments/utils/resumeContext";
import { checkMinimumOrder, minOrderShortfallMessage } from "@/shared/pricing/pricingEngine";
import { outletConfigService } from "@/features/stores/services/outletConfigService";
import { branchIdForQuotedFees } from "@/features/checkout/state/checkoutFeesTypes";

export class PaymentRepository {
  readonly name = "PaymentRepository";

  constructor(private readonly service = paymentsService) {}

  private lastFingerprint: string | null = null;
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

  /**
   * Stable idempotency key per cart contents: retries of the same checkout
   * reuse the open gateway order instead of minting a second payable order.
   */
  private idempotencyKeyFor(fingerprint: string): string {
    if (this.lastFingerprint !== fingerprint) {
      this.lastFingerprint = fingerprint;
      // Replay-safety key, so it must not come from a predictable PRNG.
      this.lastIdempotencyKey = `chk_${randomId()}`;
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
    const uid = useAuthStore.getState().user?.id ?? null;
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
    const deliveryQuoteId =
      sel.fulfillment === "delivery"
        ? (opts?.deliveryQuoteId ??
          (checkout.checkoutFees.status === "ready"
            ? (checkout.checkoutFees.deliveryQuoteId ?? undefined)
            : undefined))
        : undefined;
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
      totals: totalsRes.data,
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
    const fingerprint = JSON.stringify([
      opts?.resumeOrderId?.trim() || null,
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
      this.createdCheckout &&
      this.createdCheckout.fingerprint === fingerprint &&
      requestedInternalId === this.createdCheckout.internalOrderId
        ? this.createdCheckout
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
      this.createdCheckout !== null &&
      this.createdCheckout.fingerprint !== fingerprint &&
      requestedInternalId === this.createdCheckout.internalOrderId;
    const adoptableInternalId =
      requiresFreshAttempt || requestedIdBelongsToOtherCheckout ? null : requestedInternalId;

    // A gateway order already minted for this exact checkout is reused as-is:
    // exactly ONE Razorpay order per attempt, on the server's own amount, and
    // no second order write or network round-trip.
    // A DISCOUNTED cached gateway order is never handed back locally: only the
    // server can verify its slot in a transaction, so the retry goes through
    // createPaymentOrder. Non-discounted orders keep the one-call cache.
    if (
      !opts?.resumeOrderId &&
      recorded?.gatewayOrder &&
      !quoteChanged &&
      !(
        ((recorded.gatewayOrder as unknown as { pricing?: { discount?: number } }).pricing
          ?.discount ?? 0) > 0
      )
    ) {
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
    // there is no client-minted checkout token in the contract (the old
    // `chk_<random>` value was a fabricated security artifact that the backend
    // never read).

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

    // CUS-09: when this checkout's draft/gateway pair already exists, reuse it.
    let internalOrderId: string;
    const resumeOrderId = opts?.resumeOrderId?.trim() || null;
    if (resumeOrderId) {
      // Resuming an abandoned unpaid server draft: bind the gateway order to
      // that existing id and never create a second order.
      internalOrderId = resumeOrderId;
      usePaymentStore.getState().setInternalOrderId(resumeOrderId);
    } else if (recorded && !requiresFreshAttempt) {
      internalOrderId = recorded.internalOrderId;
    } else {
      const pending = await orderRepository.createOnlineDraft({
        // D1: a requested id that belongs to another checkout's document is
        // never adopted — that doc still describes the old mode/address.
        orderId: adoptableInternalId ?? undefined,
        deliveryQuoteId,
        // The same bound branch the gateway order below will carry.
        branchId: branchId ?? null,
      });
      if (!pending.success) return pending;
      internalOrderId = pending.data.id;
      this.createdCheckout = {
        fingerprint,
        deliveryQuoteId: deliveryQuoteId ?? null,
        internalOrderId,
        gatewayOrder: null,
      };
    }
    usePaymentStore.getState().setInternalOrderId(internalOrderId);

    const orderRes = await this.service.createOrder({
      amount: totalsRes.data.grandTotal,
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
    });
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
      this.createdCheckout = {
        fingerprint,
        deliveryQuoteId: deliveryQuoteId ?? null,
        internalOrderId,
        gatewayOrder: orderRes.data,
      };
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
        await orderRepository.markPaymentFailed(internalOrderId).catch(() => undefined);
      } else {
        logger.warn("payments.create_order_failed_unproven_noncapture", {
          code: orderRes.error.code,
          internalOrderId,
        });
      }
    }
    return orderRes;
  }

  verifyPayment(result: PaymentResult): Promise<ApiResult<PaymentVerification>> {
    // checkout opens the gateway without stamping the pending internal order
    // id onto `PaymentResult`. Attach it centrally here (from the payment
    // store) so verification always binds to the internal order instead of
    // the gateway id. Do not require every screen to remember this.
    const store = usePaymentStore.getState();
    const gatewayBound = !store.gatewayOrderId || store.gatewayOrderId === result.orderId;
    const pendingInternal =
      result.internalOrderId || !gatewayBound ? undefined : (store.internalOrderId ?? undefined);
    const enriched: PaymentResult =
      result.internalOrderId || !pendingInternal
        ? result
        : { ...result, internalOrderId: pendingInternal };
    return this.service.verify(enriched);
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
  ): void {
    persistPendingGatewayResult(uid, result);
  }

  loadPendingGatewayResult(
    uid: string | null | undefined,
  ): PendingGatewayReturn | null {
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
      return fail(
        "NO_PENDING_GATEWAY_RETURN",
        "No interrupted payment to re-verify.",
        false,
      );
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

/** A gateway callback result persisted across a reload until verified. */
export interface PendingGatewayReturn {
  /** Razorpay gateway order id (`order_XXXX`). */
  orderId: string;
  paymentId: string;
  signature: string;
  method: PaymentResult["method"];
  /** Internal `orders/{id}` the gateway order was bound to, when known. */
  internalOrderId: string | null;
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
      internalOrderId:
        typeof parsed.internalOrderId === "string" ? parsed.internalOrderId : null,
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
