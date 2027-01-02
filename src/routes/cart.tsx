import * as React from "react";
import { createFileRoute, useNavigate, Link } from "@tanstack/react-router";
import { MapPin, Trash2 } from "lucide-react";
import { toast } from "sonner";

import { AppShell } from "@/shared/layouts/AppShell";
import { FailureState } from "@/shared/components/feedback/FailureState";
import { Skeleton } from "@/shared/components/feedback/Skeleton";
import { ConfirmDialog } from "@/shared/components/common/ConfirmDialog";
import { BrandMascot } from "@/shared/components/common/BrandMascot";
import { useHydrated } from "@/shared/hooks/useHydrated";
import { useKitchenHours } from "@/shared/hooks/useKitchenHours";
import { KitchenClosedBanner } from "@/shared/components/feedback/KitchenClosedBanner";
import { kitchenClosedMessage } from "@/core/constants/operatingHours";
import { formatINR } from "@/core/utils/format";
import { PayableLiveTotal } from "@/shared/components/common/PayableLiveTotal";
import type { ApiResult } from "@/core/network/http";
import { toUserMessage } from "@/core/errors/userMessages";
import { cartBillView } from "@/features/cart/utils/cartBill";
import { useCartPersistHydrated } from "@/features/cart/hooks/useCartPersistHydrated";

import {
  cartRepository,
  useCartStore,
  selectItemCount,
  CartItemRow,
  BillBreakdown,
  PromoInput,
  CookingInstructionsSection,
} from "@/features/cart";
import type { CartTotals } from "@/features/cart/models";
import { useStoreSelection } from "@/features/stores/state/storeStore";
import { useCheckoutStore } from "@/features/checkout";
import { FulfillmentSheet } from "@/features/stores/components/FulfillmentSheet";
import { useAddressStore, selectSelectedAddress } from "@/features/addresses";
import { useAuthStore, selectIsAuthenticated } from "@/features/auth/state/authStore";
import { RecentOrdersRail } from "@/features/orders/components/RecentOrdersRail";

export const Route = createFileRoute("/cart")({
  head: () => ({
    meta: [
      { title: "Your Cart — Burgonomics (100% Pure Vegetarian)" },
      {
        name: "description",
        content: "Review your 100% Pure Veg Burgonomics cart and order breakdown.",
      },
    ],
  }),
  component: CartPage,
});

function CartPage() {
  const navigate = useNavigate();
  const hydrated = useHydrated();
  const persistHydrated = useCartPersistHydrated();

  const lines = useCartStore((s) => s.lines);
  const cartStoreId = useCartStore((s) => s.storeId);
  const syncPending = useCartStore((s) => s.syncPending);
  const promo = useCartStore((s) => s.promo);
  const status = useCartStore((s) => s.status);
  const error = useCartStore((s) => s.error);
  const itemCount = useCartStore(selectItemCount);
  const activeStore = useStoreSelection((s) => s.activeStore);
  const fulfillment = useStoreSelection((s) => s.fulfillment);
  const setFulfillment = useStoreSelection((s) => s.setFulfillment);
  const selectedAddress = useAddressStore(selectSelectedAddress);
  const isAuthenticated = useAuthStore(selectIsAuthenticated);
  const uid = useAuthStore((s) => s.user?.id ?? null);
  // A ready checkout quote (returning from /checkout) prices the packaging and
  // courier fee this basket will actually be charged, so the cart may print them.
  const checkoutFees = useCheckoutStore((s) => s.checkoutFees);

  const [totals, setTotals] = React.useState<CartTotals | null>(null);
  const [computing, setComputing] = React.useState(false);
  // Fail-closed billing (mirrors checkout.tsx): a totals computation failure
  // used to be dropped on the floor, leaving the PREVIOUS basket's total on
  // screen with Proceed to Checkout still enabled. A stale bill must never
  // stand behind a live CTA.
  const [totalsFailed, setTotalsFailed] = React.useState(false);
  // Prices persisted in `burg.cart` are caller-supplied ESTIMATES until the
  // live menu has been read on this mount: `addItem` stores whatever
  // `unitPrice` the route passed, and a stale (or hand-edited) cart can carry
  // a ₹1 line straight into the payable total. Verified before any amount is
  // presented as final.
  const [pricesVerified, setPricesVerified] = React.useState(false);
  const [repriceFailed, setRepriceFailed] = React.useState(false);
  const [repriceAttempt, setRepriceAttempt] = React.useState(0);
  const [confirmClear, setConfirmClear] = React.useState(false);
  const [checkoutBusy, setCheckoutBusy] = React.useState(false);
  const [fulfillmentOpen, setFulfillmentOpen] = React.useState(false);
  // Fulfillment is part of a coupon quote (the server prices the offer for the
  // chosen fulfillment), so a change must re-quote before any amount is shown.
  // `promoQuoteStale` is the fail-closed state after a retryable re-quote
  // failure: the coupon stays applied for checkout, but no bill is priced with
  // its stale discount. The refs mirror the flags synchronously so the
  // recompute effect in the same commit cannot resurrect stale totals.
  const [promoRequoting, setPromoRequoting] = React.useState(false);
  const [promoQuoteStale, setPromoQuoteStale] = React.useState(false);
  const promoQuoteSeqRef = React.useRef(0);
  const promoQuotePendingRef = React.useRef(false);
  const promoQuoteStaleRef = React.useRef(false);
  const quotedFulfillmentRef = React.useRef(fulfillment);
  const promoRef = React.useRef(promo);
  const fulfillmentRef = React.useRef(fulfillment);
  // Owner decision 2026-11-25 (#1): the delivery tip is HIDDEN at launch, so
  // no tip UI exists and no tip is added to any "To Pay" figure. The persisted
  // store field is left at 0 by every writer (checkout zeroes it), and no order
  // or payment payload carries a tip any more — see `setTipAmount` usage.
  // One in-flight write per line: a fast double-tap used to fire two concurrent
  // updateQuantity calls from the same stale quantity. The ref is the guard for
  // taps inside one commit; the state disables both steppers of that line.
  const pendingLineIdsRef = React.useRef<Set<string>>(new Set());
  const [pendingLineIds, setPendingLineIds] = React.useState<Set<string>>(() => new Set());
  // Kitchen-hours gate — re-checked on a 30s tick and on tab focus, so a cart
  // left open overnight locks itself at 23:00 IST.
  const kitchen = useKitchenHours();

  // Outlet/account lifecycle: a note written for one outlet must not follow
  // the customer to another. The fence keeps a guest draft through sign-in and
  // never clears from a route unmount (which would wipe a fresh draft).
  const activeStoreId = activeStore?.id ?? null;
  React.useEffect(() => {
    useCheckoutStore.getState().bindNotesScope(uid, activeStoreId);
  }, [uid, activeStoreId]);

  // WCAG 2.2 SC 2.4.11 (Focus Not Obscured): the sticky summary is a fixed bar,
  // so nothing else on the page can know how much of the viewport it eats. At
  // 200% text it measured 323px while the content reserved a hard-coded 10rem,
  // and `scrollPaddingBottom` computed to `auto` — every Tab target landed
  // underneath it.
  //
  // This is a CALLBACK REF, not a mount-only effect, because the bar's presence
  // is conditional: the first commit renders the hydration skeleton (and an
  // empty or failed cart renders neither), so a `useEffect(..., [])` would run
  // once against a null ref and could never recover — nothing measured, no
  // observer attached, and the height of a removed bar left behind for the next
  // route to reserve. A ref callback fires exactly when this node mounts and
  // again with `null` when it goes away, so attach and cleanup cannot drift
  // from the bar's real lifecycle.
  const [summaryPinned, setSummaryPinned] = React.useState(true);
  const summaryCleanup = React.useRef<(() => void) | null>(null);
  const attachSummary = React.useCallback((node: HTMLDivElement | null) => {
    // Detach whatever the previous node owned before deciding about this one.
    summaryCleanup.current?.();
    summaryCleanup.current = null;

    if (!node || typeof document === "undefined") return;
    const root = document.documentElement;
    let attached = true;
    const apply = () => {
      if (!attached) return;
      const height = Math.ceil(node.getBoundingClientRect().height);
      if (!Number.isFinite(height) || height <= 0) {
        root.style.removeProperty("--cart-summary-height");
        return;
      }
      const css = getComputedStyle(root);
      const top = parseFloat(css.getPropertyValue("--top-chrome-height")) || 56;
      const bottom = parseFloat(css.getPropertyValue("--bottom-nav-offset")) || 86;
      const viewport = window.visualViewport?.height ?? window.innerHeight;
      // A241px summary +86px nav +56px header left NO usable band at390px
      // height (360/200% native zoom). Padding cannot fix an empty scrollport.
      // Keep at least half the viewport and a44px control + two8px gaps free;
      // otherwise the same summary stays reachable in normal document flow.
      const pinned = height < viewport / 2 && viewport - top - bottom - height >= 60;
      setSummaryPinned(pinned);
      root.style.setProperty("--cart-summary-height", pinned ? `${height}px` : "0px");
    };
    // Remove ONLY the property this component owns. The nav bar's offset and
    // any other root-level style belong to their own owners and must survive a
    // cart unmount, so nothing here rewrites the style attribute wholesale.
    const release = () => {
      root.style.removeProperty("--cart-summary-height");
    };

    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(apply);
    observer?.observe(node);
    window.addEventListener("resize", apply);
    window.visualViewport?.addEventListener("resize", apply);
    summaryCleanup.current = () => {
      attached = false;
      observer?.disconnect();
      window.removeEventListener("resize", apply);
      window.visualViewport?.removeEventListener("resize", apply);
      release();
    };
    apply();
  }, []);

  // Defensive, not load-bearing. React DOES call a ref callback with `null`
  // when the node unmounts (including whole-route teardown), so the detach above
  // already releases the property on navigation. This unmount effect is kept
  // only as belt-and-braces for the case where the callback never runs - an
  // end-of-life render where React skips ref detach. It is idempotent: releasing
  // a property that is already gone is a no-op, and it never touches any root
  // style this component does not own.
  React.useEffect(() => () => summaryCleanup.current?.(), []);

  const recompute = React.useCallback(async () => {
    // Never price the bill while a fulfillment re-quote is pending or has gone
    // stale — `calculateTotals` would read the previous fulfillment's discount.
    if (promoQuotePendingRef.current || promoQuoteStaleRef.current) return;
    setComputing(true);
    const res = await cartRepository.calculateTotals();
    setComputing(false);
    if (res.success) {
      setTotals(res.data);
      setTotalsFailed(false);
      return;
    }
    // Fail closed: log the raw failure (never customer copy) and drop the
    // stale totals so the summary cannot keep quoting the previous basket.
    console.error("[cart] totals recompute failed:", res.error);
    setTotalsFailed(true);
    setTotals(null);
  }, []);

  // Re-quote the applied coupon for a NEW fulfillment. `calculateTotals` only
  // re-prices the stored discount, so without this the delivery coupon stayed
  // priced for takeaway/dine-in (and vice versa) until checkout. Policy mirrors
  // `refreshPromoForBasket`: success commits the fresh quote, a definitive
  // refusal clears the coupon, and a retryable failure keeps it applied but
  // leaves every amount hidden (`promoQuoteStale`) instead of showing the old
  // discount as if it still held.
  const requotePromoForFulfillment = React.useCallback(
    async (
      targetFulfillment: typeof fulfillment,
      promoSnapshot: { code: string; offerId?: string },
    ) => {
      const repo = cartRepository as unknown as {
        applyPromo?: (input: {
          code?: string;
          offerId?: string;
        }) => Promise<ApiResult<{ code: string; offerId?: string; discount: number }>>;
        removePromo?: () => Promise<unknown>;
      };
      const seq = ++promoQuoteSeqRef.current;
      quotedFulfillmentRef.current = targetFulfillment;
      promoQuotePendingRef.current = true;
      promoQuoteStaleRef.current = false;
      setPromoQuoteStale(false);
      setPromoRequoting(true);
      // Drop the bill priced with the previous fulfillment's coupon at once:
      // the sticky total and breakdown must never keep quoting it.
      setTotals(null);
      setTotalsFailed(false);
      if (typeof repo.applyPromo !== "function") {
        promoQuotePendingRef.current = false;
        promoQuoteStaleRef.current = true;
        setPromoRequoting(false);
        setPromoQuoteStale(true);
        return;
      }
      let res: Awaited<ReturnType<NonNullable<typeof repo.applyPromo>>>;
      try {
        res = await repo.applyPromo.call(cartRepository, {
          code: promoSnapshot.code,
          offerId: promoSnapshot.offerId,
        });
      } catch (err) {
        console.error("[cart] coupon re-quote on fulfillment change failed:", err);
        if (seq !== promoQuoteSeqRef.current) return;
        promoQuotePendingRef.current = false;
        promoQuoteStaleRef.current = true;
        setPromoRequoting(false);
        setPromoQuoteStale(true);
        return;
      }
      if (seq !== promoQuoteSeqRef.current) return;
      if (!res.success) {
        const retryable =
          res.error.retryable === true || res.error.code === "COUPON_CHECK_UNAVAILABLE";
        if (!retryable) {
          let cleared = false;
          if (typeof repo.removePromo === "function") {
            try {
              await repo.removePromo.call(cartRepository);
              cleared = true;
            } catch {
              cleared = false;
            }
          }
          if (seq !== promoQuoteSeqRef.current) return;
          if (!cleared) {
            const setState = (
              useCartStore as unknown as { setState?: (partial: { promo: null }) => void }
            ).setState;
            if (typeof setState === "function") {
              try {
                setState({ promo: null });
                cleared = true;
              } catch {
                cleared = false;
              }
            }
          }
          promoQuotePendingRef.current = false;
          promoQuoteStaleRef.current = !cleared;
          setPromoRequoting(false);
          setPromoQuoteStale(!cleared);
          if (cleared) await recompute();
          return;
        }
        promoQuotePendingRef.current = false;
        promoQuoteStaleRef.current = true;
        setPromoRequoting(false);
        setPromoQuoteStale(true);
        return;
      }
      promoQuotePendingRef.current = false;
      promoQuoteStaleRef.current = false;
      setPromoRequoting(false);
      setPromoQuoteStale(false);
      // applyPromo has committed the fresh quote; price the bill from it (the
      // engine-capped `promoDiscount`), never from the pre-change amount.
      await recompute();
    },
    [recompute],
  );

  // Mount-time reprice against the living menu. `revalidateWithProducts`
  // replaces caller-supplied line prices with the catalogue price and flips
  // 86'd lines to unavailable, so nothing downstream ever prices an estimate;
  // until it answers, the route renders a "re-checking" state instead of an
  // amount. A failed check is an error state, never a licence to charge the
  // cached figure.
  //
  // The ref keeps the line snapshot readable without re-running the check on
  // every quantity tap (the effect fires per mount / retry / line-count change
  // AFTER cart persist has hydrated).
  const linesRef = React.useRef(lines);
  linesRef.current = lines;
  promoRef.current = promo;
  fulfillmentRef.current = fulfillment;
  React.useEffect(() => {
    // `cartStore` has `skipHydration: true` and rehydrates only after async
    // auth bootstrap in `__root.tsx` — AFTER `useHydrated()` turns true. If we
    // ran (and marked prices verified) on the pre-hydration `lines: []`, the
    // persisted lines would then land with stale cached `unitPrice` and a
    // permanently true `pricesVerified` (deps never fired again). Wait for
    // persist hydration, then run on the actual rehydrated lines.
    if (!hydrated || !persistHydrated) return;
    let active = true;
    const verifyPrices = (
      cartRepository as {
        validateAndRefreshPriceLock?: () => Promise<
          ApiResult<{ revalidated: boolean; messages: string[] }>
        >;
      }
    ).validateAndRefreshPriceLock;
    // Genuinely empty AFTER persist hydration / partial repository double:
    // nothing to verify, so the empty-cart UX keeps its behaviour.
    if (linesRef.current.length === 0 || typeof verifyPrices !== "function") {
      setPricesVerified(true);
      return;
    }
    // `validateAndRefreshPriceLock` re-reads the live menu, refreshes each
    // line's `unitPrice` via `revalidateWithProducts`, and only THEN resolves
    // `revalidated: true` — never mark verified before that resolves.
    setPricesVerified(false);
    setRepriceFailed(false);
    const failReprice = (reason: unknown) => {
      console.error("[cart] price re-check failed:", reason);
      setTotals(null);
      setPricesVerified(false);
      setRepriceFailed(true);
    };
    void verifyPrices.call(cartRepository).then(
      (result) => {
        if (!active) return;
        if (result.success && result.data.revalidated) {
          setPricesVerified(true);
          return;
        }
        failReprice(result.success ? result.data.messages : result.error);
      },
      (err: unknown) => {
        if (active) failReprice(err);
      },
    );
    return () => {
      active = false;
    };
  }, [hydrated, persistHydrated, lines.length, repriceAttempt]);

  // A fulfillment change from anywhere re-quotes the applied coupon first.
  // Declared before the recompute effect so its synchronous claim
  // (`quotedFulfillmentRef` + pending ref) is already in place when that
  // effect runs in the same commit; the sheet handler claims the same refs,
  // which is what makes this effect a no-op for sheet-driven changes.
  React.useEffect(() => {
    if (!hydrated || !pricesVerified) return;
    if (quotedFulfillmentRef.current === fulfillment) return;
    quotedFulfillmentRef.current = fulfillment;
    const currentPromo = promoRef.current;
    if (!currentPromo) return;
    void requotePromoForFulfillment(fulfillment, currentPromo);
  }, [fulfillment, hydrated, pricesVerified, requotePromoForFulfillment]);

  React.useEffect(() => {
    if (!hydrated || !pricesVerified) return;
    if (promoQuotePendingRef.current || promoQuoteStaleRef.current) return;
    if (promoRef.current && quotedFulfillmentRef.current !== fulfillment) return;
    void recompute();
  }, [hydrated, pricesVerified, lines, fulfillment, promo, checkoutFees, recompute]);

  if (!hydrated) return <CartSkeleton />;

  if (status === "error" && error) {
    return (
      <AppShell title="Your cart" backTo="/menu" showTabs showTopBar>
        <FailureState
          title="We couldn't load your cart"
          message={error}
          onRetry={() => {
            // Clearing only the totals left `status:"error"` pinned, so the
            // failure screen survived a successful retry. Clear the cart error
            // state itself, then reprice.
            useCartStore.setState({
              error: null,
              status: lines.length > 0 ? "ready" : "empty",
            });
            void recompute();
          }}
        />
      </AppShell>
    );
  }

  if (lines.length === 0) {
    return (
      <AppShell title="Your cart" backTo="/menu" showTabs showTopBar>
        <div className="mx-auto max-w-[520px] px-4 py-12 space-y-8">
          <div className="space-y-4 text-center">
            <div className="mx-auto flex h-24 w-24 items-center justify-center">
              {/* Decorative beside the heading: empty alt keeps AT from announcing the brand name as content. */}
              <BrandMascot size={88} float alt="" />
            </div>
            <div className="space-y-1">
              <h2 className="text-xl font-semibold text-text">Your burger box is empty</h2>
              <p className="mx-auto max-w-[320px] text-sm text-text-secondary">
                Your cart is empty. Add a burger, a side or a shake.
              </p>
            </div>
            <div className="pt-2">
              <Link
                to="/menu"
                className="inline-flex min-h-11 items-center gap-2 rounded-full bg-primary px-6 py-3 type-button text-primary-foreground shadow-sm transition-colors hover:bg-primary-hover active:scale-[0.98]"
              >
                <span>See the menu</span>
              </Link>
            </div>
          </div>

          {/* Recent orders are an authenticated, empty-cart-only surface: a
              guest issues zero history reads, and a filled cart never shows a
              reorder rail.

              Keyed by the canonical uid so an account switch (A -> B) while
              this empty cart stays mounted remounts the rail: without it the
              rail's `orders` state still holds A's rows during B's first
              commit (the in-flight guard stops stale responses, not loaded
              state). */}
          <RecentOrdersRail key={uid ?? "guest"} enabled={isAuthenticated} />

          {/* No kitchen-note editor on an empty cart: there is nothing to cook
              yet, so this surface offers past reorders instead. A saved
              checkout draft is left exactly as-is (never cleared here) and the
              editor comes back with the first item, in the filled branch. */}
        </div>
      </AppShell>
    );
  }

  const onQuantity = async (lineId: string, next: number) => {
    if (pendingLineIdsRef.current.has(lineId)) return;
    pendingLineIdsRef.current.add(lineId);
    setPendingLineIds(new Set(pendingLineIdsRef.current));
    try {
      await cartRepository.updateQuantity(lineId, next);
    } finally {
      pendingLineIdsRef.current.delete(lineId);
      setPendingLineIds(new Set(pendingLineIdsRef.current));
    }
  };

  const onRemove = async (lineId: string, name: string) => {
    await cartRepository.removeItem(lineId);
    toast(`Removed ${name}`, { duration: 2000 });
  };

  const onClear = async () => {
    await cartRepository.clear();
    toast.success("Cart cleared");
  };

  const onCheckout = async () => {
    // Ordering follows the active outlet's own hours — the banner explains why.
    if (!kitchen.isOpen) {
      toast.error(kitchenClosedMessage(kitchen));
      return;
    }
    setCheckoutBusy(true);
    const validation = await cartRepository.validateCart();
    if (!validation.success || !validation.data.valid) {
      setCheckoutBusy(false);
      // Curated cart-issue copy passes through; the failure branch is typed
      // raw-capable (CartRepository), so it is logged + mapped.
      if (!validation.success) console.error("[cart] validation failed:", validation.error);
      toast.error(
        validation.success
          ? (validation.data.issues[0]?.message ?? "Some items are no longer available.")
          : toUserMessage(validation.error),
      );
      return;
    }
    const prep = await cartRepository.prepareCheckout();
    setCheckoutBusy(false);
    if (!prep.success) {
      // Curated repo copy (EMPTY_CART) — no raw text on this path.
      toast.error(prep.error.message);
      return;
    }
    void navigate({ to: "/checkout" });
  };

  const subtotal = totals?.subtotal ?? lines.reduce((sum, l) => sum + l.unitPrice * l.quantity, 0);
  // The ENGINE-capped discount is authoritative for display: the raw store
  // coupon can be stale after a basket edit (the retryable quote failure keeps
  // it), and rendering it directly produced a discount larger than the basket
  // with a ₹0 To Pay and inflated savings. `totals.promoDiscount` is clamped to
  // the subtotal by the pricing engine.
  // Belt-and-braces on top of the engine cap: never display (or subtract) more
  // than the discounted basket, even if a totals payload arrives uncapped.
  const discountCap = Math.max(0, subtotal - Math.max(0, totals?.itemDiscount ?? 0));
  const discountAmount = Math.min(Math.max(0, totals?.promoDiscount ?? 0), discountCap);
  // R8/P2: when a ready checkout quote for THIS order type is on hand the cart
  // prints the server's packaging/courier figures and adds their GST; without
  // one both rows read "Calculated at checkout" and only the FOOD GST is added
  // (a packaging GST must never be charged behind a hidden packaging row).
  const bill = cartBillView({
    totals,
    checkoutFees,
    fulfillment,
    subtotal,
    discountAmount,
    // F5 — item-level discounts are subtracted by the engine from the taxable
    // amount; To Pay must subtract them too or it overstates the payable.
    itemDiscount: Math.max(0, totals?.itemDiscount ?? 0),
    storeId: cartStoreId ?? activeStoreId,
  });
  const { packagingFee, packagingKnown, deliveryFee, deliveryFeeKnown, gstAmount: gst } = bill;
  // D31–D33: loyalty redemption withdrew from the customer app, so the cart
  // contributes zero points discount here and in the payloads.
  // Owner decision 2026-11-25 (#1): the delivery tip is hidden at launch and is
  // part of NO total — "To Pay" is food + GST + packaging + delivery only.
  const finalToPay = bill.toPay;
  // Only a total computed from VERIFIED line prices may be presented as
  // payable. Neither a failed re-check nor a failed computation keeps the
  // previous figure on screen.
  const totalsReady =
    pricesVerified && !totalsFailed && totals !== null && !promoRequoting && !promoQuoteStale;

  // The coupon chip is fed only engine-priced amounts: while a re-quote is
  // pending/stale (or no verified bill exists) the stored discount and its
  // savings label — both quoted for the previous fulfillment — are withheld,
  // and the label is dropped whenever it no longer matches the capped amount.
  const displayPromo = !promo
    ? null
    : totalsReady
      ? {
          ...promo,
          discount: discountAmount,
          savingsLabel: promo.discount === discountAmount ? promo.savingsLabel : undefined,
        }
      : { ...promo, discount: 0, savingsLabel: undefined };

  // The checkout CTA stays in the tab order while blocked: a native
  // `disabled` button is unfocusable and the kitchen-closed reason (which
  // lives only in `title`) is unreachable to keyboard and touch AT.
  // `aria-disabled` plus an associated reason keeps the block perceivable
  // while the click guard below makes it a no-op. The block condition is
  // unchanged, so checkout still gates on exactly the same states.
  const checkoutBlocked = checkoutBusy || lines.length === 0 || !kitchen.isOpen || !totalsReady;
  const checkoutBlockReason = !kitchen.isOpen ? kitchenClosedMessage(kitchen) : undefined;

  return (
    <AppShell
      title="Your Cart"
      backTo="/menu"
      showTabs
      showTopBar
      contentClassName="pb-[calc(var(--cart-summary-height,0px)+var(--bottom-nav-offset,86px)+env(safe-area-inset-bottom,0px)+1rem)]"
      rightSlot={
        <button
          type="button"
          onClick={() => setConfirmClear(true)}
          aria-label="Clear cart"
          className="flex h-11 w-11 items-center justify-center rounded-full text-text-secondary hover:bg-bg-secondary hover:text-error transition-colors cursor-pointer"
        >
          <Trash2 className="h-4.5 w-4.5" />
        </button>
      }
      bottomSlot={
        <>
          {summaryPinned && (
            <div
              aria-hidden="true"
              data-testid="cart-bottom-backdrop"
              className="pointer-events-none fixed inset-x-0 bottom-0 z-20 h-[calc(var(--bottom-nav-offset,86px)+env(safe-area-inset-bottom,0px))] bg-background"
            />
          )}
          <div
            ref={attachSummary}
            data-testid="cart-summary"
            className={`border-t border-divider bg-surface p-4 ${
              summaryPinned
                ? "fixed inset-x-0 bottom-[calc(var(--bottom-nav-offset,86px)+env(safe-area-inset-bottom,0px))] z-30 border-b"
                : "relative mb-[calc(var(--bottom-nav-offset,86px)+env(safe-area-inset-bottom,0px))]"
            }`}
          >
            <div className="mx-auto flex max-w-[520px] flex-wrap items-center justify-between gap-3">
              <div>
                <p className="text-sm font-medium text-text-secondary">Estimated Total</p>
                <PayableLiveTotal
                  label="Estimated total"
                  display={totalsReady ? formatINR(finalToPay) : "—"}
                  className="type-price whitespace-nowrap text-xl text-text-primary"
                />
                <p className="type-caption font-semibold text-text-secondary">
                  {!pricesVerified && !repriceFailed
                    ? "Re-checking live menu prices…"
                    : promoRequoting
                      ? "Re-checking your coupon for this order type…"
                      : totalsFailed || repriceFailed || promoQuoteStale
                        ? "Bill unavailable — checkout is paused"
                        : packagingKnown || deliveryFeeKnown
                          ? "Packaging and delivery fee included"
                          : "Packaging and delivery fee calculated at checkout"}
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  if (checkoutBlocked) return;
                  void onCheckout();
                }}
                aria-disabled={checkoutBlocked || undefined}
                aria-describedby={checkoutBlockReason ? "cart-checkout-block-reason" : undefined}
                title={checkoutBlockReason}
                className="flex min-h-12 min-w-0 flex-1 basis-[12rem] items-center justify-center gap-2 rounded-lg bg-primary px-4 py-3 type-button text-primary-foreground transition-colors hover:bg-primary-hover active:scale-[0.98] disabled:opacity-50 cursor-pointer aria-disabled:opacity-50"
              >
                <span>{!kitchen.isOpen ? "Kitchen Closed" : "Proceed to Checkout"}</span>
              </button>
              {checkoutBlockReason ? (
                <span id="cart-checkout-block-reason" className="sr-only">
                  {checkoutBlockReason}
                </span>
              ) : null}
            </div>
          </div>
        </>
      }
    >
      <div className="mx-auto max-w-[520px] space-y-6 px-5 py-6 sm:px-6">
        {/* Kitchen closed: menu browsing stays open, checkout is gated. */}
        <KitchenClosedBanner />

        {/* Fail-closed billing: a bill that could not be computed or re-checked
            is shown as an error with a retry, and the CTA stays disabled — the
            old behaviour silently kept the previous basket's total. */}
        {(totalsFailed || repriceFailed) && (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-large)] border border-error/30 bg-error/10 p-4 type-caption text-error"
          >
            <p className="min-w-0 flex-1">
              {totalsFailed
                ? "We couldn't compute your bill just now, so checkout is paused. You will never be charged a stale total."
                : "We couldn't re-check today's prices, so checkout is paused. You will never pay an outdated total."}
            </p>
            <button
              type="button"
              onClick={() => {
                if (promoQuoteStale && promoRef.current) {
                  void requotePromoForFulfillment(fulfillmentRef.current, promoRef.current);
                } else if (totalsFailed) {
                  void recompute();
                } else {
                  setRepriceAttempt((attempt) => attempt + 1);
                }
              }}
              className="min-h-11 shrink-0 rounded-full border border-error/40 px-4 font-semibold text-error hover:bg-error/10"
            >
              {totalsFailed ? "Retry bill" : "Retry price check"}
            </button>
          </div>
        )}

        {/* Offline change notice. The cart lives on THIS device (zustand
            persist → `burg.cart`); nothing is queued for a server, so this must
            not promise a background sync. The honest statement is what really
            happens: prices and availability are re-checked by
            CartRepository.validateCart when the customer continues online. */}
        {syncPending && (
          <div
            role="status"
            className="rounded-[var(--radius-large)] border border-divider bg-bg-secondary p-4 type-caption text-text-secondary"
          >
            Your cart is saved on this device. When you continue to checkout, we&apos;ll re-check
            prices and availability before you pay.
          </div>
        )}
        {/* Fulfillment & Store Banner */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-divider pb-5">
          <div className="flex min-w-0 flex-1 items-start gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center text-primary-text">
              <MapPin className="h-4.5 w-4.5" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="type-caption font-semibold text-primary-text">
                  {fulfillment === "delivery"
                    ? "Delivery"
                    : fulfillment === "takeaway"
                      ? "Takeaway"
                      : fulfillment === "dinein"
                        ? "Dine-In"
                        : // No selection (legacy persisted state). Pricing
                          // defaults this to delivery, so claiming Dine-In was
                          // a false order-type label on a money screen.
                          "Choose order type"}
                </span>
              </div>
              <p className="type-body break-words font-medium text-text-primary">
                {fulfillment === "delivery"
                  ? selectedAddress
                    ? `${selectedAddress.customLabel || selectedAddress.label} • ${selectedAddress.line1}`
                    : "Select Delivery Address"
                  : activeStore
                    ? activeStore.name
                    : "Select Branch"}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setFulfillmentOpen(true)}
            className="-mr-2 inline-flex min-h-11 shrink-0 cursor-pointer items-center px-2 type-caption font-semibold text-primary-text hover:underline"
          >
            Change
          </button>
        </div>

        {/* Cart Line Items */}
        <section aria-labelledby="items-heading" className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 id="items-heading" className="type-title-medium text-text-primary">
              {itemCount === 1 ? "Item" : "Items"} in Box ({itemCount})
            </h2>
            {computing && <span className="type-caption text-text-secondary">Recalculating…</span>}
          </div>
          <div>
            {lines.map((line) => (
              <CartItemRow
                key={line.lineId}
                line={line}
                onQuantityChange={(q) => void onQuantity(line.lineId, q)}
                quantityPending={pendingLineIds.has(line.lineId)}
                onRemove={() => void onRemove(line.lineId, line.name)}
              />
            ))}
          </div>
          <div className="pt-1">
            <Link
              to="/menu"
              className="inline-flex min-h-11 items-center type-caption font-semibold text-primary-text hover:underline"
            >
              + Add more items from menu
            </Link>
          </div>
        </section>

        {/* ONE order-level kitchen note (the same channel order creation reads).
            Per-item editors and the instruction-chip writer are gone. */}
        <CookingInstructionsSection />

        {/* Promo & Coupons */}
        <section aria-labelledby="promo-heading" className="space-y-2">
          <h2 id="promo-heading" className="type-title-medium text-text-primary">
            Apply Coupon
          </h2>
          <PromoInput
            applied={displayPromo}
            onChanged={() => {
              // A coupon applied/removed here is already quoted for the current
              // fulfillment by `applyPromo`, so it supersedes any in-flight
              // fulfillment re-quote and may price the bill immediately.
              promoQuoteSeqRef.current += 1;
              promoQuotePendingRef.current = false;
              promoQuoteStaleRef.current = false;
              quotedFulfillmentRef.current = fulfillmentRef.current;
              setPromoRequoting(false);
              setPromoQuoteStale(false);
              void recompute();
            }}
          />
        </section>

        {/* D31–D33: loyalty redemption/earned-balance UI withdrew from the
            customer app; server-held balances and ledger history are untouched. */}

        {/* Delivery Partner Tip — REMOVED (owner decision 2026-11-25 #1). The
            tip is hidden at launch: no selector, no copy, no total. */}

        {/* Transparent Financial Bill Breakdown — packaging and the courier fare
            are only known at checkout (R8/P2). Rendered only from verified
            totals; an unverified or failed bill keeps its own honest state
            instead of printing cached line prices as a payable breakdown. */}
        {totalsReady ? (
          <BillBreakdown
            subtotal={subtotal}
            discountAmount={discountAmount}
            deliveryFee={deliveryFee}
            deliveryFeeKnown={deliveryFeeKnown}
            packagingKnown={packagingKnown}
            packagingFee={packagingFee}
            gstAmount={gst}
            toPay={finalToPay}
            fulfillment={fulfillment ?? undefined}
          />
        ) : (
          <div
            role="status"
            className="rounded-[var(--radius-large)] border border-divider bg-bg-secondary p-4 type-caption text-text-secondary"
          >
            <p>
              {promoRequoting
                ? "Re-checking your coupon for this order type before showing your bill…"
                : promoQuoteStale
                  ? "We couldn't re-check your coupon for this order type, so no bill is shown until it passes."
                  : !pricesVerified && !repriceFailed && !totalsFailed
                    ? "Re-checking live menu prices before showing your bill…"
                    : totalsFailed
                      ? "Your bill couldn't be computed. Retry above to see the breakdown."
                      : "Today's prices couldn't be verified, so no bill is shown until they are."}
            </p>
            {promoQuoteStale && promo ? (
              <button
                type="button"
                onClick={() => void requotePromoForFulfillment(fulfillment, promo)}
                className="mt-3 min-h-11 rounded-full border border-divider px-4 font-semibold text-text-primary hover:bg-surface"
              >
                Retry coupon check
              </button>
            ) : null}
          </div>
        )}
      </div>

      <ConfirmDialog
        open={confirmClear}
        onOpenChange={setConfirmClear}
        title="Clear your cart?"
        description="This will remove all items from your cart. This action cannot be undone."
        confirmLabel="Clear cart"
        destructive
        onConfirm={() => void onClear()}
      />

      <FulfillmentSheet
        open={fulfillmentOpen}
        onOpenChange={setFulfillmentOpen}
        store={activeStore}
        value={fulfillment}
        onConfirm={(f) => {
          const currentPromo = promoRef.current;
          if (currentPromo && f !== fulfillment) {
            // Claim the new fulfillment and drop the old bill synchronously,
            // before the store update can trigger a recompute priced with the
            // previous fulfillment's coupon; then re-quote against `f`.
            quotedFulfillmentRef.current = f;
            promoQuotePendingRef.current = true;
            promoQuoteStaleRef.current = false;
            setPromoRequoting(true);
            setPromoQuoteStale(false);
            setTotals(null);
            setFulfillment(f);
            setFulfillmentOpen(false);
            void requotePromoForFulfillment(f, currentPromo);
          } else {
            setFulfillment(f);
            setFulfillmentOpen(false);
          }
        }}
      />
    </AppShell>
  );
}

function CartSkeleton() {
  return (
    <AppShell title="Your cart" backTo="/menu" showTabs showTopBar>
      <div className="mx-auto max-w-[520px] space-y-3 px-4 py-4">
        <Skeleton className="h-12 w-full rounded-2xl" />
        <Skeleton className="h-16 w-full rounded-2xl" />
        <Skeleton className="h-28 w-full rounded-2xl" />
        <Skeleton className="h-28 w-full rounded-2xl" />
        <Skeleton className="h-40 w-full rounded-2xl" />
      </div>
    </AppShell>
  );
}
