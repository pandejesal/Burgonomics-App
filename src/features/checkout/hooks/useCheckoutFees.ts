/**
 * useCheckoutFees (R8) — keeps a server quote alive for the checkout/payment
 * screens.
 *
 * Quotes on entry and whenever the address, store or fulfillment changes; the
 * coordinator drops stale answers, so an in-flight quote for the previous
 * address can never land on the new one. Re-quotes shortly after expiry so a
 * customer who sat on the screen is never charged against a dead quote.
 */
import * as React from "react";
import { useHydrated } from "@/shared/hooks/useHydrated";
import { useStoreSelection } from "@/features/stores/state/storeStore";
import { useCartStore } from "@/features/cart/state/cartStore";
import { useAddressStore, selectSelectedAddress } from "@/features/addresses";
import { asPricingFulfillment } from "@/shared/pricing/pricingEngine";
import { useCheckoutStore } from "@/features/checkout/state/checkoutStore";
import { useAuthStore, selectIsAuthenticated } from "@/features/auth/state/authStore";
import {
  QUOTE_REFRESH_GRACE_MS,
  buildCheckoutFeesContext,
  checkoutFeesKey,
  type CheckoutFeesState,
} from "@/features/checkout/state/checkoutFeesTypes";
import { quoteCheckoutFees } from "@/features/checkout/services/checkoutQuote";
import {
  deliveryQuoteView,
  type DeliveryQuoteView,
} from "@/features/checkout/utils/deliveryQuoteView";
import {
  outletConfigService,
  type CheckoutConfig,
} from "@/features/stores/services/outletConfigService";

export interface UseCheckoutFeesResult {
  state: CheckoutFeesState;
  view: DeliveryQuoteView;
  /** Forces a fresh quote (retry button, 409 recovery). Resolves with the state. */
  refresh: () => Promise<CheckoutFeesState>;
  /**
   * The outlet's server-owned checkout facts (branch link, fee/pricing inputs,
   * online-acceptance) from checkout-config, or `null` until the server
   * states them. Additive: existing consumers read only `state`/`view`.
   */
  checkoutConfig: CheckoutConfig | null;
}

/**
 * CUS-16 resume: paying an EXISTING order must quote against that order's
 * outlet and drop pin, not against whatever the cart/store store happens to
 * hold (usually nothing — the cart is empty by then).
 */
export interface CheckoutFeesContextOverride {
  storeId: string | null;
  branchId: string | null;
  fulfillment: string | null;
  dropLat: number | null;
  dropLng: number | null;
}

export function useCheckoutFees(override?: CheckoutFeesContextOverride): UseCheckoutFeesResult {
  const hydrated = useHydrated();
  // CUS-17: /checkout/fees is an authenticated endpoint. A signed-out visitor
  // must never trigger a guaranteed 401; the cart/checkout read "Calculated at
  // checkout" and signing in remains the path that unlocks a real quote.
  const isAuthenticated = useAuthStore(selectIsAuthenticated);
  const fulfillment = useStoreSelection((s) => s.fulfillment);
  const activeStore = useStoreSelection((s) => s.activeStore);
  const address = useAddressStore(selectSelectedAddress);
  const state = useCheckoutStore((s) => s.checkoutFees);
  const cartLines = useCartStore((s) => s.lines);
  const cartSubtotalPaise = React.useMemo(
    () =>
      cartLines.reduce(
        (sum, line) =>
          sum +
          Math.round(
            (Number(line.unitPrice ?? line.price) || 0) * (Number(line.quantity) || 0) * 100,
          ),
        0,
      ),
    [cartLines],
  );

  const orderType = asPricingFulfillment(override ? override.fulfillment : fulfillment);
  const storeId = override ? override.storeId : (activeStore?.id ?? null);

  // The branch link is a server fact now (checkout-config), never a store-doc
  // field. A resume override already carries the order's server-written
  // branchId; the live-cart path resolves it from the outlet's config. Until
  // (or unless) the config answers, branchId stays null and the quote still
  // goes to the server by storeId alone — an unavailable endpoint degrades to
  // the storeId quote instead of blocking checkout — and a later config
  // answer changes the context key, so the fee quote re-runs with the branch.
  // Binding rule (chosen over blocking place-order): every ready quote
  // records the exact store/branch it was priced with, and order/draft/
  // gateway creation must reuse THAT branch (see `branchIdForQuotedFees`) —
  // a branchless quote can only produce a branchless order, never a mixed
  // pair from a branch resolved independently afterwards.
  const [checkoutConfig, setCheckoutConfig] = React.useState<CheckoutConfig | null>(null);
  const [checkoutConfigStoreId, setCheckoutConfigStoreId] = React.useState<string | null>(null);
  const needsCheckoutConfig = !override && hydrated && isAuthenticated && !!storeId;
  React.useEffect(() => {
    if (!needsCheckoutConfig || !storeId) return;
    let cancelled = false;
    void outletConfigService.getCheckoutConfig(storeId).then((res) => {
      if (cancelled || !res.success) return;
      setCheckoutConfig(res.data);
      setCheckoutConfigStoreId(storeId);
    });
    return () => {
      cancelled = true;
    };
  }, [needsCheckoutConfig, storeId]);

  const branchId = override
    ? override.branchId
    : checkoutConfigStoreId === storeId
      ? (checkoutConfig?.branchId ?? null)
      : null;
  const dropLat = override ? override.dropLat : (address?.lat ?? null);
  const dropLng = override ? override.dropLng : (address?.lng ?? null);

  const ctx = React.useMemo(
    () =>
      buildCheckoutFeesContext({
        storeId,
        branchId,
        orderType,
        dropLat,
        dropLng,
        cartSubtotalPaise: override ? null : cartSubtotalPaise,
      }),
    [storeId, branchId, orderType, dropLat, dropLng, override, cartSubtotalPaise],
  );
  const key = checkoutFeesKey(ctx);
  const ctxRef = React.useRef(ctx);
  ctxRef.current = ctx;

  React.useEffect(() => {
    if (!hydrated || !isAuthenticated) return;
    void quoteCheckoutFees(ctx);
  }, [hydrated, isAuthenticated, key, ctx]);

  // R8: re-quote on expiry. A quote that dies while the screen is open must
  // never be retried on the stale fare.
  const expiresAt = state.status === "ready" ? state.expiresAt : null;
  React.useEffect(() => {
    if (!hydrated || !isAuthenticated || expiresAt === null) return;
    const delay = Math.max(0, expiresAt - Date.now()) + QUOTE_REFRESH_GRACE_MS;
    const timer = setTimeout(() => {
      void quoteCheckoutFees(ctxRef.current);
    }, delay);
    return () => clearTimeout(timer);
  }, [hydrated, isAuthenticated, expiresAt, key]);

  const refresh = React.useCallback(() => {
    if (!isAuthenticated) return Promise.resolve(useCheckoutStore.getState().checkoutFees);
    return quoteCheckoutFees(ctxRef.current);
  }, [isAuthenticated]);

  const view = deliveryQuoteView({
    state,
    fulfillment: orderType,
    hasAddress: dropLat !== null && dropLng !== null,
    // P3-3: the quote is only this screen's when it was priced for the same
    // store/branch. A resume override is the ORDER's outlet; the live path is
    // the selected one.
    storeId,
    branchId,
    dropLat,
    dropLng,
  });

  return {
    state,
    view,
    refresh,
    checkoutConfig: override || checkoutConfigStoreId !== storeId ? null : checkoutConfig,
  };
}
