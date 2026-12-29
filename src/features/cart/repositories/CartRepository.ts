/**
 * CartRepository — the sole entry point UI components use to mutate or
 * read the cart.
 *
 * The basket itself is DEVICE state: the persisted Zustand `cartStore`, priced
 * locally by the shared `pricingEngine`. No server-side cart exists, so writes
 * here are synchronous device writes, not REST mutations, and the totals they
 * produce are advisory — the server re-prices the basket at checkout.
 *
 * Coupon authority belongs to the backend: `applyPromo` / `validateCart` ask
 * `OfferRepository`, which quotes (`POST /coupons/quote`, `GET /coupons/available`)
 * against the real basket, and the server re-quotes before payment. Petpooja
 * sees the confirmed ORDER (through the server's POS push), never cart lines.
 * `prepareCheckout` snapshots this basket for the checkout flow.
 */
import type { ApiResult } from "@/core/network/http";
import { ok, fail } from "@/core/network/http";
import { generateSecureId } from "@/shared/utils/cryptoUtils";
import { CART_FULL_MESSAGE, useCartStore, signatureOf } from "@/features/cart/state/cartStore";
import { useStoreSelection } from "@/features/stores/state/storeStore";
import type {
  AppliedPromo,
  CartLine,
  CartTotals,
  CartValidation,
  Fulfillment,
} from "@/features/cart/models";
import { calculateTotals } from "@/features/cart/services/cartService";
import { couponSelectionsForLine } from "@/features/cart/utils/couponSelections";
import { offerRepository } from "@/features/offers/repositories/OfferRepository";
import { selectObservedOffline, useAppConfig } from "@/core/state/appConfigStore";
import {
  asPricingFulfillment,
  checkMinimumOrder,
  minOrderShortfallMessage,
  resolvePricingConfig,
} from "@/shared/pricing/pricingEngine";
import { useCheckoutStore } from "@/features/checkout/state/checkoutStore";
import { isCheckoutFeesExpired } from "@/features/checkout/state/checkoutFeesTypes";

export interface AddItemInput {
  storeId: string;
  productId: string;
  name: string;
  imageUrl?: string;
  fallbackImageUrl?: string;
  veg?: boolean;
  unitPrice: number;
  quantity: number;
  modifiers?: CartLine["modifiers"];
  notes?: string;
  meta?: Record<string, unknown>;
}

/**
 * Auth session hiccups (AUTH_REQUIRED) and throttling (HTTP 429) are failures
 * to CHECK a coupon, never proof the coupon itself is dead — even though the
 * transport marks AUTH_REQUIRED non-retryable (retrying cannot sign the user
 * in). Never delete an applied coupon on these.
 */
function isCouponAuthOrThrottleError(error: {
  code: string;
  statusCode?: unknown;
  details?: Record<string, unknown>;
}): boolean {
  return (
    error.code === "AUTH_REQUIRED" ||
    error.statusCode === 429 ||
    error.details?.statusCode === 429 ||
    error.details?.status === 429
  );
}

export class CartRepository {
  readonly name = "CartRepository";

  /**
   * Monotonic promo-quote sequence. Every new quote (apply / refresh /
   * recheck) and every explicit clear/remove bumps it, so a slow quote that
   * resolves after a newer one — or after the basket was cleared or the
   * store switched — is recognised as stale and never commits its promo.
   */
  private promoQuoteSeq = 0;

  /**
   * Identity of the basket a quote was priced against (lines + store + epoch
   * + fulfillment). Fulfillment must be in the fingerprint: a promo is quoted
   * for a delivery/takeaway context, and switching fulfillment does not bump
   * `basketEpoch` — without it, a quote that resolves after the switch would
   * commit a discount priced for the wrong context.
   */
  private basketFingerprint(): string {
    const s = useCartStore.getState();
    return `${this.getFulfillment()}|${s.storeId ?? ""}|${s.basketEpoch ?? 0}|${s.lines
      .map((l) => `${l.lineId}:${l.productId}:${l.quantity}:${l.unitPrice}`)
      .join(",")}`;
  }

  private promoIdentity(promo: AppliedPromo | null | undefined): string {
    return promo ? `${promo.code}|${promo.offerId ?? ""}` : "";
  }

  // -- Reads -----------------------------------------------------------
  getLines(): CartLine[] {
    return useCartStore.getState().lines;
  }
  getStoreId(): string | null {
    return useCartStore.getState().storeId;
  }
  /**
   * `null` when no fulfillment has been chosen (store selected without a
   * supported mode, selection cleared). Callers must fail closed on null
   * instead of silently pricing/quoting the cart as delivery: that applied
   * the delivery minimum and delivery-context promos to takeaway baskets.
   */
  getFulfillment(): Fulfillment | null {
    return useStoreSelection.getState().fulfillment ?? null;
  }
  getPromo(): AppliedPromo | null {
    return useCartStore.getState().promo;
  }

  // -- Mutations -------------------------------------------------------

  /**
   * Marks the cart pending-sync when a mutation lands offline, so the UI can
   * say "will sync when back online" instead of silently looking synced.
   * Cleared on the next successful validate/prepare after reconnect.
   *
   * Keyed on OBSERVED offline, not the raw flag: a native cold start boots
   * `isOnline: false` while connectivity is merely unconfirmed, and claiming
   * "pending sync" then would be a false statement about the connection.
   */
  private markSyncState() {
    try {
      const state = useAppConfig.getState();
      useCartStore.getState().setSyncPending(selectObservedOffline(state));
    } catch {
      // Store unavailable (tests) — local mutation still applies.
    }
  }

  /**
   * Add an item to the cart. Rejects if the cart already contains lines
   * from a different store — the caller must clear or prompt first.
   */
  async addItem(input: AddItemInput): Promise<ApiResult<CartLine>> {
    const s = useCartStore.getState();
    if (s.storeId && s.storeId !== input.storeId) {
      return {
        success: false,
        error: {
          code: "STORE_MISMATCH",
          message: "Clear your cart before adding items from a different store.",
        },
      };
    }
    const line: CartLine = {
      lineId: `${input.productId}-${Date.now()}-${generateSecureId(4)}`,
      productId: input.productId,
      storeId: input.storeId,
      name: input.name,
      imageUrl: input.imageUrl,
      fallbackImageUrl: input.fallbackImageUrl,
      veg: input.veg,
      unitPrice: input.unitPrice,
      quantity: Math.min(99, Math.max(1, Math.floor(input.quantity) || 1)),
      modifiers: input.modifiers ?? [],
      notes: input.notes,
      availability: "available",
      meta: input.meta,
    };
    s.addLine(line);
    this.markSyncState();
    const currentLines = useCartStore.getState().lines;
    const sig = signatureOf(line);
    // A new distinct line beyond MAX_CART_LINES is refused by cartStore;
    // do not report a false ok() (which would toast 'Added' alongside the cap error).
    if (!currentLines.some((l) => signatureOf(l) === sig)) {
      return fail("CART_FULL", CART_FULL_MESSAGE, false);
    }
    await this.refreshPromoForBasket();
    // addLine may have merged into an existing row, which keeps its original
    // lineId and accumulates quantity. Return the stored row, not the
    // throwaway input line.
    const storedLine =
      currentLines.find((l) => l.lineId === line.lineId) ??
      currentLines.find((l) => signatureOf(l) === sig) ??
      line;
    return ok(storedLine);
  }

  async updateQuantity(lineId: string, quantity: number): Promise<ApiResult<void>> {
    useCartStore.getState().updateQuantity(lineId, quantity);
    this.markSyncState();
    await this.refreshPromoForBasket();
    return ok(undefined);
  }

  async updateNotes(lineId: string, notes: string): Promise<ApiResult<void>> {
    useCartStore.getState().updateNotes(lineId, notes);
    this.markSyncState();
    return ok(undefined);
  }

  async removeItem(lineId: string): Promise<ApiResult<void>> {
    useCartStore.getState().removeLine(lineId);
    this.markSyncState();
    await this.refreshPromoForBasket();
    return ok(undefined);
  }

  async clear(): Promise<ApiResult<void>> {
    // Invalidate any in-flight quote first: it must not resurrect a promo
    // onto the emptied basket when its server answer lands.
    this.promoQuoteSeq += 1;
    useCartStore.getState().clear();
    return ok(undefined);
  }

  /**
   * Switch fulfillment AND re-quote any applied promo for the new context.
   * The basket fingerprint already fences in-flight quotes, but a promo
   * committed earlier still carries the old context's discount until
   * something re-quotes it — totals would keep showing it under the new
   * fulfillment's fees. Mirrors refreshPromoForBasket policy: a definitive
   * refusal clears the coupon, a retryable failure keeps it (validateCart
   * rechecks and blocks checkout in that case).
   */
  async setFulfillment(f: Fulfillment): Promise<void> {
    const previous = this.getFulfillment();
    useStoreSelection.getState().setFulfillment(f);
    if (previous === f) return;
    this.promoQuoteSeq += 1;
    await this.refreshPromoForBasket();
  }

  // -- Calculations ----------------------------------------------------

  /**
   * The one pricing schedule every surface bills against: launch defaults,
   * the live delivery quote, and the outlet's minimum-order override.
   *
   * Read here (not at each call site) so the cart preview, the checkout bill,
   * and the amount sent to the gateway can never diverge — the old per-item
   * packing charge plus a screen-local fee estimate produced three different
   * totals for one basket.
   *
   * This also removed the old hard dependency on `activeStore.pricing`: an
   * outlet doc without a `pricing` block used to fail closed and block every
   * bill. The app-level schedule IS the published price list, so the bill no
   * longer depends on optional per-doc data being present.
   */
  private pricingConfigFor(fulfillment: Fulfillment) {
    const store = useStoreSelection.getState().activeStore;
    const fees = useCheckoutStore.getState().checkoutFees;
    // A ready quote is only this basket's quote when it was priced for the
    // SAME fulfillment, the SAME store, and has not expired. The fees state
    // otherwise survives fulfillment/store switches (nothing resets it), so
    // the old code charged takeaway baskets the packaging figure quoted for
    // a delivery order — and kept showing expired courier fares in totals.
    const quoteStoreId = useCartStore.getState().storeId ?? store?.id ?? null;
    const quote =
      fees.status === "ready" &&
      fees.orderType === asPricingFulfillment(fulfillment) &&
      !isCheckoutFeesExpired(fees) &&
      (!fees.storeId || fees.storeId === quoteStoreId)
        ? fees
        : null;
    // Delivery fee: server quote only (R8). No quote ⇒ 0, never a static fare;
    // checkout refuses to take payment until the quote is ready.
    const deliveryQuoteFee =
      quote && asPricingFulfillment(fulfillment) === "delivery" ? quote.deliveryFee : null;
    // Packaging: the matching ready quote's figure, or the delivery
    // unserviceable response's figure for this same store (when stamped).
    // Off delivery the fee must stay 0: a stale unserviceable delivery quote
    // must never charge packaging on a dine-in/takeaway basket the server
    // prices at fee 0, nor leak across stores when switching outlets.
    const packagingFee = quote
      ? quote.packagingFee
      : asPricingFulfillment(fulfillment) === "delivery" &&
          fees.status === "unserviceable" &&
          (!fees.storeId || fees.storeId === quoteStoreId)
        ? fees.packagingFee
        : null;
    return resolvePricingConfig({
      fulfillment,
      deliveryQuoteFee,
      packagingFee,
      // The SAME quote's outlet threshold decides the free-delivery waiver in
      // the cart/checkout totals. Absent on a legacy quote → Rs.300 default.
      freeDeliveryThresholdPaise: quote?.freeDeliveryThresholdPaise ?? null,
      storeOverride: store?.pricing ?? null,
    });
  }

  async calculateTotals(): Promise<ApiResult<CartTotals>> {
    const s = useCartStore.getState();
    const fulfillment = this.getFulfillment();
    if (!fulfillment) {
      return {
        success: false,
        error: {
          code: "FULFILLMENT_REQUIRED",
          message: "Choose delivery, takeaway or dine-in before we price your cart.",
          retryable: true,
        },
      };
    }

    try {
      const totals = calculateTotals({
        lines: s.lines,
        fulfillment,
        promo: s.promo,
        pricingConfig: this.pricingConfigFor(fulfillment),
      });
      return ok(totals);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        error: {
          code: "PRICING_CALCULATION_ERROR",
          message: msg,
        },
      };
    }
  }

  // -- Promo / offers --------------------------------------------------

  /**
   * Apply an offer to the cart. Delegates to OfferRepository — the frontend
   * never validates or computes discounts locally: the SERVER prices the cart
   * and answers with the discount (audit 2026-11-20 §1.6). Accepts either a
   * coupon `code` or a repository-provided `offerId`.
   */
  async applyPromo(
    codeOrInput: string | { code?: string; offerId?: string },
  ): Promise<ApiResult<AppliedPromo>> {
    const s = useCartStore.getState();
    // Quote fencing: remember exactly which basket/store this quote prices.
    // If the basket changes, is cleared, or the store switches while the
    // server answers, the quote is stale and must not be committed.
    const quoteSeq = ++this.promoQuoteSeq;
    const quoteFingerprint = this.basketFingerprint();
    const isStaleQuote = () =>
      quoteSeq !== this.promoQuoteSeq || quoteFingerprint !== this.basketFingerprint();
    const fulfillment = this.getFulfillment();
    if (!fulfillment) {
      // No context to quote against: never send the server a guessed
      // "delivery" fulfillment for a basket that may be takeaway/dine-in.
      return {
        success: false,
        error: {
          code: "FULFILLMENT_REQUIRED",
          message: "Choose delivery, takeaway or dine-in before applying a coupon.",
          retryable: true,
        },
      };
    }

    try {
      const payload = typeof codeOrInput === "string" ? { code: codeOrInput } : codeOrInput;
      const res = await offerRepository.apply({
        ...payload,
        storeId: s.storeId ?? undefined,
        // The server prices these from the catalogue; the local subtotal is
        // kept only for callers that still read it, and is never trusted.
        lines: s.lines.map((line) => ({
          productId: String(line.productId),
          quantity: line.quantity,
          price: line.unitPrice,
          ...couponSelectionsForLine(line),
        })),
      });
      if (!res.success) return res;
      if (isStaleQuote()) {
        // The basket was cleared, the store switched, or a newer quote
        // superseded this one while the server answered. Committing now
        // would resurrect a promo onto a basket it was never priced for.
        return {
          success: false,
          error: {
            code: "PRICING_CALCULATION_ERROR",
            message: "Your cart changed while the coupon was being checked — please try again.",
            retryable: true,
          },
        };
      }
      const applied: AppliedPromo = {
        offerId: res.data.offerId,
        code: res.data.code,
        description: res.data.title,
        discount: res.data.discount,
        savingsLabel: res.data.savingsLabel,
        type: res.data.type,
      };
      useCartStore.getState().setPromo(applied);
      return ok(applied);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        error: {
          code: "PRICING_CALCULATION_ERROR",
          message: msg,
        },
      };
    }
  }

  async removePromo(): Promise<ApiResult<void>> {
    // Invalidate in-flight quotes so a late server answer cannot resurrect
    // the promo being removed.
    this.promoQuoteSeq += 1;
    const current = useCartStore.getState().promo;
    const identity = this.promoIdentity(current);
    if (current?.offerId) {
      await offerRepository.remove(current.offerId);
    }
    // Only clear if the promo on the cart is still the one being removed —
    // a different coupon applied meanwhile must survive.
    const now = useCartStore.getState();
    if (this.promoIdentity(now.promo) === identity) {
      now.setPromo(null);
    }
    return ok(undefined);
  }

  /**
   * Re-quote the applied coupon against the basket as it is NOW. Every basket
   * mutation (add / quantity / remove) changes what the server would grant,
   * so a discount quoted for the old basket must not be trusted for the new
   * one — removing items could otherwise leave a discount larger than the
   * subtotal, and adding items would under-quote a still-valid coupon.
   *
   * Policy mirrors `validateCart`: a fresh quote updates the discount, a
   * definitive refusal (minimum no longer met, expired, …) clears the coupon,
   * and an unreachable authority keeps it — a network blip must not delete a
   * discount the customer chose.
   */
  private async refreshPromoForBasket(): Promise<void> {
    const promo = useCartStore.getState().promo;
    if (!promo) return;
    if (useCartStore.getState().lines.length === 0) return;
    const fingerprint = this.basketFingerprint();
    const identity = this.promoIdentity(promo);
    const res = await this.applyPromo({ code: promo.code, offerId: promo.offerId });
    if (res.success) return; // applyPromo already fenced its own commit
    if (!res.error.retryable && !isCouponAuthOrThrottleError(res.error)) {
      // Definitive refusal clears the coupon — but only the very promo this
      // refresh quoted, and only if the basket/store has not changed since
      // (applyPromo reports a changed basket as a retryable stale quote,
      // which never reaches this branch; this guards the identity too).
      const now = useCartStore.getState();
      if (this.basketFingerprint() === fingerprint && this.promoIdentity(now.promo) === identity) {
        now.setPromo(null);
      }
    }
  }

  // -- Validation / checkout hand-off ---------------------------------

  async validateCart(): Promise<ApiResult<CartValidation>> {
    // Refresh an expired price lock BEFORE judging availability, then judge
    // the state that refresh produced. `s` used to be captured here, before
    // the await, so a line the refresh had just marked `unavailable` (newly
    // 86'd, or missing from the live menu) still validated as available and
    // the FIRST submit went through — exactly the submit the refresh exists
    // to block.
    let availabilityVerified = true;
    if (useCartStore.getState().isPriceLockExpired()) {
      const refresh = await this.validateAndRefreshPriceLock();
      availabilityVerified = refresh.success && refresh.data.revalidated;
      if (!availabilityVerified) {
        const { logger } = await import("@/core/logging/logger");
        logger.warn("cart.availability_unverified", {
          messages: refresh.success ? refresh.data.messages : [refresh.error.message],
        });
      }
    }

    // Re-read after the await: revalidation REPLACES `lines` (availability,
    // prices) and renews the lock.
    const s = useCartStore.getState();

    // Fail closed: an unverified menu could be hiding an 86'd item, so never
    // report a valid cart we could not check.
    if (!availabilityVerified) {
      return ok({
        valid: false,
        issues: [
          {
            code: "other",
            message:
              "We couldn't verify item availability just now. Check your connection and try again.",
          },
        ],
      });
    }

    const issues: CartValidation["issues"] = s.lines
      .filter((line) => line.availability === "unavailable")
      .map((line) => ({
        lineId: line.lineId,
        code: "unavailable" as const,
        message: line.unavailableReason ?? `${line.name} is currently out of stock.`,
      }));

    // C6 (session 20261129): the delivery minimum, here as well as in
    // `PaymentRepository.validateForPayment()`. That gate's only caller is the
    // `/payment` route; the primary path (cart -> `/checkout` ->
    // `createPaymentOrder` -> gateway) never ran it, so a below-minimum delivery
    // basket reached the Razorpay modal. The server refuses it too now
    // (`deliveryMinimum.ts`), and this is the copy the customer sees first.
    if (s.lines.length > 0) {
      const fulfillment = this.getFulfillment();
      if (!fulfillment) {
        // No chosen context: block checkout instead of defaulting to delivery
        // (which also wrongly applied the delivery minimum below).
        issues.push({
          code: "other",
          message: "Choose delivery, takeaway or dine-in to continue.",
        });
      } else if (fulfillment === "delivery") {
        const totalsRes = await this.calculateTotals();
        if (totalsRes.success) {
          const check = checkMinimumOrder(
            totalsRes.data.subtotal,
            fulfillment,
            useStoreSelection.getState().activeStore?.pricing?.minOrderAmount,
          );
          if (!check.met) {
            issues.push({ code: "min_order", message: minOrderShortfallMessage(check) });
          }
        }
      }
    }
    const res: ApiResult<CartValidation> = ok({ valid: issues.length === 0, issues });
    // Revalidate any persisted promo against the repository (active
    // status, min-order, context) at the CURRENT subtotal. A tampered or
    // stale burg.cart promo is dropped and reported — checkout never sees
    // a discount the offers backend wouldn't grant right now.
    const promo = useCartStore.getState().promo;
    // Only re-quote when the basket itself is otherwise valid. Against an
    // already-invalid basket (unavailable line, below minimum) the server's
    // refusal proves nothing about the coupon — it may be refusing the ITEM,
    // not the code — yet the definitive-refusal branch below would clear a
    // good coupon and replace the real issues with a coupon message. Skip:
    // checkout is blocked by `issues` regardless, and fixing the basket
    // (remove/add) re-quotes the promo through refreshPromoForBasket.
    const promoFulfillment = this.getFulfillment();
    if (promo && issues.length === 0 && promoFulfillment) {
      // The SERVER prices the cart, so it needs the lines — not the local
      // subtotal. Sending only a subtotal made every recheck fail
      // `CART_EMPTY`, which wiped a perfectly good coupon and halted checkout.
      const current = useCartStore.getState();
      // Fence this recheck the same way applyPromo fences a quote: if the
      // basket is cleared, the store switches, or another promo lands while
      // the server answers, the answer must not resurrect/clear/clobber it.
      const recheckSeq = ++this.promoQuoteSeq;
      const recheckFingerprint = this.basketFingerprint();
      const recheckIdentity = this.promoIdentity(promo);
      const recheck = await offerRepository.apply({
        code: promo.code,
        offerId: promo.offerId,
        storeId: current.storeId ?? undefined,
        lines: current.lines.map((line) => ({
          productId: String(line.productId),
          quantity: line.quantity,
          price: line.unitPrice,
          ...couponSelectionsForLine(line),
        })),
      });
      const nowAfterRecheck = useCartStore.getState();
      if (
        recheckSeq !== this.promoQuoteSeq ||
        recheckFingerprint !== this.basketFingerprint() ||
        this.promoIdentity(nowAfterRecheck.promo) !== recheckIdentity
      ) {
        return ok({
          valid: false,
          issues: [
            {
              code: "other",
              message:
                "Your cart changed while we checked your coupon. Please review your cart and try again.",
            },
          ],
        });
      }
      if (!recheck.success) {
        if (recheck.error.retryable || isCouponAuthOrThrottleError(recheck.error)) {
          // The authority could not be reached (or auth/throttling refused the
          // CHECK). That does NOT prove the code is bad, so the coupon is kept
          // and checkout is blocked pending a retry rather than deleting a
          // discount the customer chose.
          return ok({
            valid: false,
            issues: [
              {
                code: "other",
                message:
                  recheck.error.code === "AUTH_REQUIRED"
                    ? `We couldn't verify your coupon ${promo.code} because your session needs to be refreshed. Please sign in again — your coupon is still saved.`
                    : "We couldn't verify your coupon just now. Check your connection and try again.",
              },
            ],
          });
        }
        useCartStore.getState().setPromo(null);
        return ok({
          valid: false,
          issues: [
            {
              code: "other",
              message: `Your coupon ${promo.code} is no longer valid and was removed.`,
            },
          ],
        });
      }
      if (recheck.data.discount !== promo.discount) {
        useCartStore.getState().setPromo({
          offerId: recheck.data.offerId,
          code: recheck.data.code,
          description: recheck.data.title,
          discount: recheck.data.discount,
          savingsLabel: recheck.data.savingsLabel,
          type: recheck.data.type,
        });
      }
    }
    this.markSyncState();
    return res;
  }

  async validateAndRefreshPriceLock(): Promise<
    ApiResult<{ revalidated: boolean; messages: string[] }>
  > {
    const s = useCartStore.getState();
    if (s.lines.length === 0) return ok({ revalidated: false, messages: [] });
    // Fence the fetch: the catalogue is requested for THIS basket/store, but
    // `revalidateWithProducts` judges whatever basket exists when the answer
    // lands. If the customer switched store or edited the basket mid-flight,
    // applying the old menu would reprice the new basket from the wrong
    // catalogue (or falsely 86 its lines) and renew the price lock for a
    // basket that was never verified — fail-open. Bail as unverified instead;
    // validateCart then fails closed and the next attempt re-fetches.
    const fingerprint = this.basketFingerprint();

    try {
      const { menuRepository } = await import("@/features/menu/repositories/MenuRepository");
      // The underlying services read the store's ENTIRE product list in one
      // query; the pagination here only slices it. A 100-item slice used to
      // leave every 86ed item beyond #100 unverified and treated as sellable —
      // request the full store scope so the check below is real.
      const productsRes = await menuRepository.listProducts(
        s.storeId ?? undefined,
        undefined,
        1,
        1000,
      );
      if (productsRes.success) {
        if (this.basketFingerprint() !== fingerprint) {
          return ok({
            revalidated: false,
            messages: ["Could not reverify menu prices - showing last known prices."],
          });
        }
        let products = productsRes.data.items;
        // Fetch live customizations for customized cart lines when the catalog
        // response omitted `customizations` (e.g. a slim payload or test mock)
        // and the repository exposes `listCustomizations`.
        const needsCustomizations = s.lines.filter((line) => {
          const hasSelections =
            (line.modifiers?.length ?? 0) > 0 || (line.customizations?.length ?? 0) > 0;
          if (!hasSelections) return false;
          const matched = products.find((p) => p.id === line.productId);
          return matched !== undefined && matched.customizations === undefined;
        });
        if (needsCustomizations.length > 0) {
          const listCustomizations = (
            menuRepository as {
              listCustomizations?: (
                productId: string,
                storeId?: string,
              ) => Promise<ApiResult<import("@/features/menu/models").CustomizationGroup[]>>;
            }
          ).listCustomizations;
          if (typeof listCustomizations === "function") {
            const uniqueIds = [...new Set(needsCustomizations.map((l) => l.productId))];
            const fetched = await Promise.all(
              uniqueIds.map(
                async (id) =>
                  [
                    id,
                    await listCustomizations.call(menuRepository, id, s.storeId ?? undefined),
                  ] as const,
              ),
            );
            if (this.basketFingerprint() !== fingerprint) {
              return ok({
                revalidated: false,
                messages: ["Could not reverify menu prices - showing last known prices."],
              });
            }
            const byId = new Map<string, import("@/features/menu/models").CustomizationGroup[]>();
            for (const [id, res] of fetched) {
              if (!res.success) {
                return ok({
                  revalidated: false,
                  messages: ["Could not reverify menu prices - showing last known prices."],
                });
              }
              byId.set(id, res.data);
            }
            products = products.map((p) =>
              byId.has(p.id) ? { ...p, customizations: byId.get(p.id) } : p,
            );
          }
        }
        const res = s.revalidateWithProducts(products);
        // Revalidation may have repriced lines, which changes the subtotal
        // the applied promo was quoted against. Re-quote it (refreshPromo
        // clears it on a definitive refusal and keeps it on a network blip)
        // instead of trusting a discount computed for the old basket.
        await this.refreshPromoForBasket();
        return ok({ revalidated: true, messages: res.messages });
      }
    } catch (err) {
      const { logger } = await import("@/core/logging/logger");
      logger.warn("cart.revalidate_failed", {
        message: err instanceof Error ? err.message : String(err),
      });
    }
    // Loop: do NOT renew the lock when revalidation failed (offline/canary).
    // Renewing would stamp a fresh lock on stale, unverified prices and the
    // checkout banner would promise a lock that was never verified. Leave
    // expired (banner hides — honest) and say so.
    return ok({
      revalidated: false,
      messages: ["Could not reverify menu prices - showing last known prices."],
    });
  }

  /**
   * Pre-navigation checkout readiness: the basket must exist. The old
   * implementation also minted a random `chk_...` token, but the backend
   * contract has no checkout-token field and never validated it; sending a
   * client-invented value was a fabricated security artifact. Keep only the
   * readiness check the cart route actually needs.
   */
  async prepareCheckout(): Promise<ApiResult<{ checkoutToken?: string }>> {
    const lines = useCartStore.getState().lines;
    if (!lines.length) {
      return {
        success: false,
        error: { code: "EMPTY_CART", message: "Your cart is empty. Please add items to proceed." },
      };
    }
    this.markSyncState();
    return ok({});
  }
}

export const cartRepository = new CartRepository();
