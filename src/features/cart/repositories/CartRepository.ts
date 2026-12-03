/**
 * CartRepository — the sole entry point UI components use to mutate or
 * read the cart. Wraps the persisted Zustand store today; tomorrow it
 * will additionally sync mutations to PETPOOJA via the backend.
 *
 * Contract mirrors the future REST surface:
 *   POST   /v1/cart/items           → addItem
 *   PATCH  /v1/cart/items/:lineId   → updateQuantity / updateNotes
 *   DELETE /v1/cart/items/:lineId   → removeItem
 *   DELETE /v1/cart                 → clear
 *   POST   /v1/cart/calculate       → calculateTotals
 *   POST   /v1/cart/promo           → applyPromo
 *   POST   /v1/cart/validate        → validateCart
 *   POST   /v1/cart/checkout/prepare→ prepareCheckout
 */
import type { ApiResult } from "@/core/network/http";
import { ok } from "@/core/network/http";
import { generateSecureId } from "@/shared/utils/cryptoUtils";
import { useCartStore } from "@/features/cart/state/cartStore";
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

/** Default used when the user hasn't chosen a fulfillment method yet. */
const DEFAULT_FULFILLMENT: Fulfillment = "delivery";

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

export class CartRepository {
  readonly name = "CartRepository";

  // -- Reads -----------------------------------------------------------
  getLines(): CartLine[] {
    return useCartStore.getState().lines;
  }
  getStoreId(): string | null {
    return useCartStore.getState().storeId;
  }
  getFulfillment(): Fulfillment {
    return useStoreSelection.getState().fulfillment ?? DEFAULT_FULFILLMENT;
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
    await this.refreshPromoForBasket();
    return ok(line);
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
    useCartStore.getState().clear();
    return ok(undefined);
  }

  setFulfillment(f: Fulfillment): void {
    useStoreSelection.getState().setFulfillment(f);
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
  private pricingConfigFor(fulfillment: Fulfillment = this.getFulfillment()) {
    const store = useStoreSelection.getState().activeStore;
    const fees = useCheckoutStore.getState().checkoutFees;
    const quote = fees.status === "ready" ? fees : null;
    // Delivery fee: server quote only (R8). No quote ⇒ 0, never a static fare;
    // checkout refuses to take payment until the quote is ready.
    const deliveryQuoteFee =
      quote && asPricingFulfillment(fulfillment) === "delivery" ? quote.deliveryFee : null;
    // Packaging: the server figure whenever it has answered (ready or — for an
    // unavailable address — its unserviceable response), else a cart estimate.
    const packagingFee =
      fees.status === "ready" || fees.status === "unserviceable" ? fees.packagingFee : null;
    return resolvePricingConfig({
      fulfillment,
      deliveryQuoteFee,
      packagingFee,
      storeOverride: store?.pricing ?? null,
    });
  }

  async calculateTotals(): Promise<ApiResult<CartTotals>> {
    const s = useCartStore.getState();

    try {
      const totals = calculateTotals({
        lines: s.lines,
        fulfillment: this.getFulfillment(),
        promo: s.promo,
        pricingConfig: this.pricingConfigFor(),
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

    try {
      const payload = typeof codeOrInput === "string" ? { code: codeOrInput } : codeOrInput;
      const res = await offerRepository.apply({
        ...payload,
        storeId: s.storeId ?? undefined,
        fulfillment: this.getFulfillment(),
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
      const applied: AppliedPromo = {
        offerId: res.data.offerId,
        code: res.data.code,
        description: res.data.title,
        discount: res.data.discount,
        savingsLabel: res.data.savingsLabel,
        type: res.data.type,
      };
      s.setPromo(applied);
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
    const s = useCartStore.getState();
    const current = s.promo;
    if (current?.offerId) {
      await offerRepository.remove(current.offerId);
    }
    s.setPromo(null);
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
    const res = await this.applyPromo({ code: promo.code, offerId: promo.offerId });
    if (!res.success && !res.error.retryable) {
      useCartStore.getState().setPromo(null);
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
      if (fulfillment === "delivery") {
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
    if (promo) {
      // The SERVER prices the cart, so it needs the lines — not the local
      // subtotal. Sending only a subtotal made every recheck fail
      // `CART_EMPTY`, which wiped a perfectly good coupon and halted checkout.
      const current = useCartStore.getState();
      const recheck = await offerRepository.apply({
        code: promo.code,
        offerId: promo.offerId,
        storeId: current.storeId ?? undefined,
        fulfillment: this.getFulfillment(),
        lines: current.lines.map((line) => ({
          productId: String(line.productId),
          quantity: line.quantity,
          price: line.unitPrice,
          ...couponSelectionsForLine(line),
        })),
      });
      if (!recheck.success) {
        if (recheck.error.retryable) {
          // The authority could not be reached. That does NOT prove the code is
          // bad, so the coupon is kept and checkout is blocked pending a retry
          // rather than silently deleting a discount the customer chose.
          return ok({
            valid: false,
            issues: [
              {
                code: "other",
                message:
                  "We couldn't verify your coupon just now. Check your connection and try again.",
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
        const res = s.revalidateWithProducts(productsRes.data.items);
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
