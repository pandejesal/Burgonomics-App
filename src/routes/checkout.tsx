import * as React from "react";
import { createFileRoute, useNavigate, Link } from "@tanstack/react-router";
import {
  MapPin,
  Clock,
  ShoppingBag,
  Pencil,
  Lock,
  ChevronRight,
  ArrowLeft,
  CheckCircle2,
  Bike,
  Store as StoreIcon,
  Utensils,
  ShieldCheck,
  CreditCard,
  Sparkles,
  Timer,
} from "lucide-react";
import { motion, AnimatePresence } from "motion/react";
import { toast } from "sonner";
import { AppShell } from "@/shared/layouts/AppShell";
import { EmptyState } from "@/shared/components/feedback/EmptyState";
import { Skeleton } from "@/shared/components/feedback/Skeleton";
import { useHydrated } from "@/shared/hooks/useHydrated";
import { useCartPersistHydrated } from "@/features/cart/hooks/useCartPersistHydrated";
import { useKitchenHours } from "@/shared/hooks/useKitchenHours";
import { KitchenClosedBanner } from "@/shared/components/feedback/KitchenClosedBanner";
import { kitchenClosedMessage } from "@/core/constants/operatingHours";
import { logger } from "@/core/logging/logger";
import { formatINR, round2 } from "@/core/utils/format";
import { PayableLiveTotal } from "@/shared/components/common/PayableLiveTotal";
import { ConfirmDialog } from "@/shared/components/common/ConfirmDialog";
import { needsRepriceAcceptance } from "@/features/checkout/utils/repriceAcceptance";
import { hasUnreviewedLegacyNotes } from "@/features/checkout/utils/orderNotes";
import { useAppConfig } from "@/core/state/appConfigStore";
import { HapticService } from "@/core/services/haptics";
import { AudioService } from "@/core/services/audio";
import { toUserMessage } from "@/core/errors/userMessages";
import type { ApiResult } from "@/core/network/http";
import { cn } from "@/lib/utils";

import { cartRepository, useCartStore, selectItemCount, PromoInput } from "@/features/cart";
import type { CartTotals } from "@/features/cart/models";
import { useStoreSelection, storeSupportsFulfillment } from "@/features/stores/state/storeStore";
import { useAuthStore, selectIsAuthenticated } from "@/features/auth/state/authStore";
import { DEFAULT_DELIVERY_RADIUS_KM } from "@/features/stores/utils/serviceArea";
import {
  useCheckoutStore,
  useCheckoutFees,
  deliveryQuoteView,
  isDeliveryQuoteRefusal,
  AddressSelector,
  FulfillmentDetailsCard,
  PaymentMethodSelector,
  WhatsappOptInCheckbox,
  calculateHaversineKm,
} from "@/features/checkout";
import { cashOnDeliveryAvailability } from "@/features/checkout/state/checkoutFeesTypes";
import {
  GETTING_DELIVERY_PRICE,
  GETTING_ORDER_PRICE,
} from "@/features/checkout/utils/deliveryQuoteView";
import {
  canRetireUnconfirmedForNewBasket,
  retirePriceChangedCashAttemptAtomic,
} from "@/features/payments/services/pendingCashOrder";
import {
  type CompletionScope,
  captureCompletionScope,
  cashSubmissionScope,
  isCompletionScopeValid,
} from "@/features/checkout/state/checkoutCompletionScope";
import {
  useAddressStore,
  selectAddresses,
  selectSelectedAddress,
  addressRepository,
} from "@/features/addresses";
import {
  ADDRESS_LOAD_FAILED_COPY,
  ADDRESS_LOADING_COPY,
  classifyAddressLoad,
} from "@/features/addresses/utils/addressLoadState";
import { usePaymentStore, paymentRepository, razorpayAdapter } from "@/features/payments";
import type { PaymentMethod, PaymentResult } from "@/features/payments/models";
import {
  clearOpenModalMarker,
  describePaymentRecovery,
  isPreModalCheckoutError,
  isProvenGatewayDecline,
  isRecoveryReason,
  resolveVerifyOutcome,
  type RecoveryReason,
} from "@/features/payments/utils/paymentRecovery";
import { bootstrapInterruptedPayment } from "@/features/payments/utils/bootstrapInterruptedPayment";
import { recheckDraftPayment } from "@/features/payments/utils/recheckDraftPayment";
import { acquireGatewayTabLock, gatewayTabLockKey } from "@/features/payments/utils/gatewayTabLock";
import {
  acquirePaymentVerifyClaim,
  PAYMENT_VERIFY_WAIT_MS,
  type PaymentVerifyClaim,
} from "@/features/payments/utils/paymentVerifyClaim";
import { PaymentRecoveryPanel } from "@/features/payments/components/PaymentRecoveryPanel";
import {
  isNonRetryableOrderFailure,
  STORE_NOT_LINKED,
} from "@/features/payments/utils/paymentFailure";
import {
  loadPaymentReconciliation,
  persistPaymentReconciliation,
  clearPaymentReconciliation,
  hydratePaymentReconciliation,
  computeBasketHash,
  isBasketEmpty,
  releaseStalePaidBasketGuard,
} from "@/features/payments/state/paymentStore";
import { orderRepository } from "@/features/orders";
import { GST_RATE_LABEL } from "@/shared/pricing/gstDisclosure";
import { cashPriceChangedPaise } from "@/features/payments/services/cashCheckoutDecision";
import { QuickAuthSheet } from "@/features/checkout/components/QuickAuthSheet";

/**
 * P1-14: order/payment failures arrive in two flavours. `ordersService` and
 * `PaymentRepository` return copy written for customers — MISSING_AUTH,
 * AUTH_CHANGED, PERSIST_FAILED ("…the kitchen never received it…") and
 * PAYMENT_RECONCILIATION_PENDING ("Do not pay again.") — while
 * `CartRepository`'s pricing catch and `paymentsService`'s transport catch
 * wrap raw exception text in `PRICING_CALCULATION_ERROR` / `GATEWAY_ERROR`.
 * Only the curated codes below pass through verbatim; every other code is
 * logged and mapped, so raw exception text can never reach the alert box or
 * a toast.
 */
const CURATED_ORDER_FAILURE_CODES = new Set([
  "MISSING_AUTH",
  "MISSING_CONTEXT",
  "AUTH_CHANGED",
  "PERSIST_FAILED",
  "PAYMENT_RECONCILIATION_PENDING",
  "INVALID_AMOUNT",
  // Money-time refusals from the pricing engine. Their messages are static,
  // customer-readable sentences (the only interpolation is the item name), so
  // passing them verbatim tells the customer WHICH item to remove instead of
  // collapsing to a generic "something went wrong".
  "ITEM_UNAVAILABLE",
  "ITEM_PRICE_UNVERIFIED",
  "MIN_ORDER",
  // F2 (staging 2026-11-21, Test 9): the outlet is closed. The server's own
  // sentence is what the customer must read, not a generic failure.
  "STORE_CLOSED",
  "COD_UNAVAILABLE",
  "COD_LIMIT_EXCEEDED",
  // Launch policy: delivery is paid online only. The server's sentence says so.
  "COURIER_COD_DISABLED",
  "ORDER_SYNC_PENDING",
]);

/**
 * R5-B3. Account-only fence for money that may already have moved. A cart or
 * note edit inside the SAME account lifetime is legitimate after verification:
 * the order must still finalize and reconciliation must still be persisted.
 * Only a different uid/session epoch may suppress those writes. The full-scope
 * guard remains for cart/note clearing, reconciliation clearing and navigation.
 */
function isSameAccountIdentity(scope: CompletionScope): boolean {
  const live = captureCompletionScope();
  return live.uid === scope.uid && live.identityEpoch === scope.identityEpoch;
}

/**
 * True when the gateway must NOT open yet: the server's validated total differs
 * from what the customer was shown and they have not accepted that exact figure.
 * Implementation lives in a DOM-free module so it is unit-testable.
 */

function orderFailureMessage(error: { code: string; message: string }): string {
  if (CURATED_ORDER_FAILURE_CODES.has(error.code)) return error.message;
  console.error("[checkout] order/payment failure:", error);
  return toUserMessage(error);
}

/**
 * Identity of the gateway return that a verify+finalize belongs to. Two tabs
 * read the SAME persisted proof, so they derive the same claim scope; the
 * payment id is unique per payment and the gateway order id keeps a later
 * session with a recycled id from adopting an old finalized record.
 */
function verifyClaimScopeId(source: {
  paymentId?: string | null;
  orderId?: string | null;
}): string {
  return source.paymentId
    ? `pay:${source.paymentId}:order:${source.orderId ?? "unknown"}`
    : `order:${source.orderId ?? "unknown"}`;
}

export const Route = createFileRoute("/checkout")({
  head: () => ({
    meta: [
      { title: "Checkout — Burgonomics (100% Pure Vegetarian)" },
      {
        name: "description",
        content:
          "Review fulfillment, delivery address, and complete your Burgonomics order securely.",
      },
    ],
  }),
  component: CheckoutPage,
});

function CheckoutPage() {
  const navigate = useNavigate();
  const hydrated = useHydrated();
  const persistHydrated = useCartPersistHydrated();

  const lines = useCartStore((s) => s.lines);
  const promo = useCartStore((s) => s.promo);
  const itemCount = useCartStore(selectItemCount);
  const priceLockExpiresAt = useCartStore((s) => s.priceLockExpiresAt);

  const activeStore = useStoreSelection((s) => s.activeStore);
  const fulfillment = useStoreSelection((s) => s.fulfillment);
  const setFulfillment = useStoreSelection((s) => s.setFulfillment);

  const isAuthenticated = useAuthStore(selectIsAuthenticated);
  const isBootstrapped = useAuthStore((s) => s.isBootstrapped);
  const user = useAuthStore((s) => s.user);

  const orderNotes = useCheckoutStore((s) => s.orderNotes);
  const legacyOrderNotes = useCheckoutStore((s) => s.legacyOrderNotes);
  const tableNumber = useCheckoutStore((s) => s.tableNumber ?? "");
  const setTableNumber = useCheckoutStore((s) => s.setTableNumber ?? (() => {}));
  // Owner decision 2026-11-25 #3: WhatsApp order updates are OPT-IN and OFF by
  // default. Only this tick-box turns the flag on, and consent is sent only then.
  const whatsappOptIn = useCheckoutStore((s) => s.whatsappOptIn === true);
  const setWhatsappOptIn = useCheckoutStore((s) => s.setWhatsappOptIn ?? (() => {}));

  const addresses = useAddressStore(selectAddresses);
  const selectedAddress = useAddressStore(selectSelectedAddress);
  const selectAddress = useAddressStore((s) => s.select);

  // CUS-18: checkout reads the ACCOUNT's addresses, not just this browser's
  // localStorage. Only the Manage Addresses screen used to seed the store, so
  // a fresh profile / second device showed "No saved delivery addresses found"
  // for an account that has them. A read in flight and a failed read are their
  // own states — neither is "you have no addresses".
  const [addressLoad, setAddressLoad] = React.useState<{
    loading: boolean;
    error: string | null;
  }>({ loading: true, error: null });
  const [addressReload, setAddressReload] = React.useState(0);
  React.useEffect(() => {
    if (!hydrated || !isBootstrapped) return;
    // Signed-out visitors have no server collection; the local (guest) list is
    // all there is and it needs no read.
    if (!isAuthenticated) {
      setAddressLoad({ loading: false, error: null });
      return;
    }
    let active = true;
    setAddressLoad({ loading: true, error: null });
    // Optional call: isolated view hosts and route test doubles may replace the
    // addresses module wholesale and expose no repository. A missing export
    // from such a double must not crash checkout.
    let seed: ReturnType<typeof addressRepository.hydrate> | undefined;
    try {
      seed = addressRepository?.hydrate?.();
    } catch {
      seed = undefined;
    }
    if (!seed) {
      setAddressLoad({ loading: false, error: null });
      return;
    }
    void seed.then(
      (res) => {
        if (!active) return;
        setAddressLoad({
          loading: false,
          error: res.success ? null : res.error.message,
        });
      },
      () => {
        if (!active) return;
        setAddressLoad({ loading: false, error: ADDRESS_LOAD_FAILED_COPY });
      },
    );
    return () => {
      active = false;
    };
  }, [hydrated, isBootstrapped, isAuthenticated, user?.id, addressReload]);
  const addressLoadState = classifyAddressLoad({
    loading: addressLoad.loading,
    error: addressLoad.error,
    count: addresses.length,
  });
  // The saved-address read has settled into a real answer (an address exists, or
  // the account genuinely has none). Until it has, the card below must not claim
  // "No delivery address selected" — a read in flight or a failed read is not an
  // empty list (CUS-18), and painting that row then removing it was the -41px
  // shift inside the 0.31-0.44 CLS window.
  //
  // Stated as "settled" rather than by listing the unsettled states, so the
  // pending flag cannot drift from `classifyAddressLoad`'s own contract.
  const addressSettled = addressLoadState === "ready" || addressLoadState === "empty";

  // R8: live server quote for delivery + packaging. Quotes on entry and on any
  // change of address/store/fulfillment; stale answers are dropped in the store.
  const { state: feesState, view: quoteView, refresh: refreshQuote } = useCheckoutFees();

  const paymentMethod = usePaymentStore((s) => s.method);
  const reconciliationPending = usePaymentStore((s) => s.reconciliationPending);
  // A finalized marker adopted from storage at mount (see the two effects
  // below). Guards the in-page release so a receipt this session just wrote is
  // never cleared by a later cart edit.
  const adoptedFinalizedRef = React.useRef(false);
  // Hydrate unresolved reconciliation (reload-safe) for the CURRENT auth scope.
  // `user?.id` is a dependency (not a mount-only read) so an in-tab account
  // switch re-hydrates instead of leaving the previous account's state behind.
  React.useEffect(() => {
    hydratePaymentReconciliation(user?.id ?? null);
    // A finalized paid-basket marker blocks only while the cart still holds
    // that basket; a cleared/changed cart releases it (see paymentStore).
    const cartNow =
      typeof useCartStore.getState === "function" ? useCartStore.getState() : { lines, promo };
    releaseStalePaidBasketGuard(
      user?.id ?? null,
      computeBasketHash(cartNow.lines, cartNow.promo?.code ?? null),
      isBasketEmpty(cartNow.lines),
    );
    // Only a marker ADOPTED from storage at mount may be released by an
    // in-page cart edit. A marker written by THIS session's finalization owns
    // the screen (its receipt must survive a later edit), so the release effect
    // below stays inert for it.
    const adopted = loadPaymentReconciliation(user?.id ?? null);
    adoptedFinalizedRef.current = !!(adopted?.finalizedOrderId && adopted.basketHash);
  }, [user?.id]);

  // An IN-PAGE basket change must release a marker ADOPTED at mount; otherwise
  // the blocked CTA is a no-op and a customer who follows the on-screen advice
  // ("clear or change the cart") - e.g. applies or removes a coupon - stays
  // blocked on "Payment under review" until a full reload. Never releases an
  // unresolved (non-finalized) record.
  const liveBasketHash = computeBasketHash(lines, promo?.code ?? null);
  React.useEffect(() => {
    if (!adoptedFinalizedRef.current) return;
    const cartNow =
      typeof useCartStore.getState === "function" ? useCartStore.getState() : { lines, promo };
    const released = releaseStalePaidBasketGuard(
      user?.id ?? null,
      computeBasketHash(cartNow.lines, cartNow.promo?.code ?? null),
      isBasketEmpty(cartNow.lines),
    );
    if (released) adoptedFinalizedRef.current = false;

    // already changes whenever lines/promo change; the store read is live.
  }, [user?.id, liveBasketHash]);
  const setPaymentMethod = usePaymentStore((s) => s.setMethod);
  const setPaymentStatus = usePaymentStore((s) => s.setStatus);
  const setPaymentFailure = usePaymentStore((s) => s.setFailure);
  const setPaymentOrder = usePaymentStore((s) => s.setOrder);
  const setPaymentVerification = usePaymentStore((s) => s.setVerification);
  const paymentFailure = usePaymentStore((s) => s.failure);
  const payStatus = usePaymentStore((s) => s.status);
  const reconciliationReason = usePaymentStore((s) => s.reconciliationReason);
  const paymentGatewayOrderId = usePaymentStore((s) => s.gatewayOrderId);
  // Post-gateway recovery state (A08 B9): rendered while the pay button is
  // blocked, so the customer sees payment id + do-not-pay-again + support
  // instead of a dead button and a toast.
  const recoveryReason: RecoveryReason | null =
    reconciliationPending && isRecoveryReason(reconciliationReason)
      ? reconciliationReason
      : payStatus === "waiting" && paymentFailure && isRecoveryReason(paymentFailure.code)
        ? paymentFailure.code
        : null;

  const [totals, setTotals] = React.useState<CartTotals | null>(null);
  // The cart total is a CLIENT estimate; the gateway is opened with the
  // SERVER's validated amount. When they differ the customer must see the
  // authoritative figure and accept it before any money screen opens.
  const [repricePrompt, setRepricePrompt] = React.useState<{
    displayed: number;
    authoritative: number;
    // The scope captured at the ACTUAL submission, not a fresh reading when
    // the customer presses Continue. A newer basket/note/session must reject.
    cash?: { attemptId: string; acceptedTotalPaise: number; scope: CompletionScope | null };
  } | null>(null);
  // A confirmed order whose submission scope went stale is terminal: booking
  // it again would create a second order. Show its id and block PAY.
  const [terminalOrderId, setTerminalOrderId] = React.useState<string | null>(null);
  // The server total already accepted, so re-entry does not loop on the same
  // difference (the divergence is structural, not a one-off).
  const acceptedServerAmount = React.useRef<number | null>(null);
  // CUS-11: once the customer accepts the server's total, the To Pay bar must
  // show that figure while Razorpay is open — not the stale client estimate.
  const [acceptedServerTotal, setAcceptedServerTotal] = React.useState<number | null>(null);
  // A NEW server quote (new deliveryQuoteId) invalidates any total accepted
  // against the previous quote: drop both acceptance stores so the payable
  // falls back to the freshly computed bill and the reprice gate re-arms.
  // The last ready quote id is kept across loading gaps, so the same quote
  // returning after a refresh does not spuriously clear the acceptance.
  const lastReadyQuoteId = React.useRef<string | null>(null);
  const readyQuoteId = feesState.status === "ready" ? feesState.deliveryQuoteId : null;
  React.useEffect(() => {
    if (!readyQuoteId) return;
    if (lastReadyQuoteId.current !== null && lastReadyQuoteId.current !== readyQuoteId) {
      acceptedServerAmount.current = null;
      setAcceptedServerTotal(null);
    }
    lastReadyQuoteId.current = readyQuoteId;
  }, [readyQuoteId]);
  // Fail-closed billing: when the totals computation fails (e.g. no store
  // pricing available), PAY must stay disabled instead of charging ₹0.
  const [totalsFailed, setTotalsFailed] = React.useState(false);
  // Prices persisted in `burg.cart` are caller-supplied estimates until the
  // live menu has been read on this mount (audit 2026-12-01 §3). A direct
  // /checkout deep link or a reload never went through the cart's own reprice,
  // so checkout verifies before it presents a payable bill.
  const [pricesVerified, setPricesVerified] = React.useState(false);
  const [repriceFailed, setRepriceFailed] = React.useState(false);
  const [repriceAttempt, setRepriceAttempt] = React.useState(0);
  const [busy, setBusy] = React.useState(false);
  // Loop 11: synchronous re-entry guard — setBusy is async, so rapid
  // double-tap fires handlePlaceOrder twice (double order creation) before
  // the disabled button re-renders. Ref flips synchronously: no double fire.
  const placeOrderInFlight = React.useRef(false);
  // R5-B4: the submission that currently owns the re-entry guard. A later
  // callback may release `busy`/`placeOrderInFlight` only while it is still this
  // exact submission; once a newer attempt binds, the old one owns nothing.
  const activeSubmission = React.useRef<CompletionScope | null>(null);
  // Synchronous success-callback marker (mirrors /payment): Razorpay fires
  // `modal.ondismiss` after `handler` too, so a dismissal arriving while
  // verification is still in flight must never clobber it. Keyed by the exact
  // submission so a stale success cannot silence a newer attempt's dismissal.
  const successSeenFor = React.useRef<CompletionScope | null>(null);
  // A duplicate gateway success callback must not verify/finalize twice. Set
  // synchronously at onSuccess entry, keyed by the submitted scope.
  const verifyStartedFor = React.useRef<CompletionScope | null>(null);
  // One in-flight AUTO server recheck per account (dismissal / reload / stall).
  // Kept separate from the manual panel action's guard so a slow background
  // recheck never swallows an explicit "Check payment status" tap (or keeps
  // that button disabled while the user is actively asking for an answer).
  const recheckInFlight = React.useRef<string | null>(null);
  const manualRecheckInFlight = React.useRef<string | null>(null);
  // Visible progress for the recovery panel's "Check payment status" action;
  // the ref above is the synchronous no-double-fire guard.
  const [recheckingPayment, setRecheckingPayment] = React.useState(false);
  const mountRecheckStartedFor = React.useRef<string | null>(null);
  const ownsGuard = (submission: CompletionScope | null) => activeSubmission.current === submission;
  const releaseGuard = (submission: CompletionScope | null) => {
    if (!ownsGuard(submission)) return false;
    // Retire ownership with the spinner: a released submission must not pass
    // ownsGuard ever again, or a late gateway callback (onFailure after a
    // finalized onSuccess, a duplicate onSuccess) could still publish into
    // the settled state. Callers that must check ownership after releasing
    // capture the boolean BEFORE calling this.
    activeSubmission.current = null;
    setBusy(false);
    placeOrderInFlight.current = false;
    return true;
  };
  // An unsafe retirement must not be followed by an automatic cash replay on
  // the next tap; the customer has to choose a method again explicitly.
  const cashRetirementBlocked = React.useRef(false);
  // M4: after QuickAuthSheet succeeds, wait until the authenticated delivery
  // quote is actually payable (`quoteView.payEnabled`) instead of firing on a
  // hardcoded 300ms timer. Route through `handlePlaceOrderRef` so the deferred
  // submission sees fresh auth/quote state, and clear on error/unserviceable/
  // cart edit/auth cancellation/unmount.
  const [pendingPostAuthSubmit, setPendingPostAuthSubmit] = React.useState(false);
  const pendingPostAuthRef = React.useRef(false);
  const pendingPostAuthBasketRef = React.useRef<string | null>(null);
  const postAuthSucceededRef = React.useRef(false);
  const prevAuthenticatedRef = React.useRef(isAuthenticated);
  const clearPendingPostAuthSubmit = React.useCallback(() => {
    pendingPostAuthRef.current = false;
    pendingPostAuthBasketRef.current = null;
    setPendingPostAuthSubmit(false);
  }, []);
  const handlePlaceOrderRef = React.useRef<
    (cash?: {
      attemptId: string;
      acceptedTotalPaise: number;
      scope: CompletionScope | null;
    }) => Promise<void>
  >(async () => {});
  React.useEffect(() => {
    handlePlaceOrderRef.current = handlePlaceOrder;
  });
  React.useEffect(
    () => () => {
      pendingPostAuthRef.current = false;
      pendingPostAuthBasketRef.current = null;
    },
    [],
  );
  // Offline gate: the banner promises checkout is disabled offline — enforce
  // it. Tapping PAY offline used to fire Razorpay into a generic failure.
  const isOnline = useAppConfig((s) => s.isOnline);
  const [validationError, setValidationError] = React.useState<string | null>(null);
  // A quote that was still loading when the customer pressed PAY (or finished
  // OTP sign-in) used to paint its "Getting delivery price" pending copy into
  // the red validation banner and leave it there after the quote arrived, so a
  // payable screen still looked broken. The pending copy is not an error: drop
  // it as soon as the server has quoted this order, while keeping real
  // validation failures (address, geofence, kitchen) intact.
  React.useEffect(() => {
    if (!quoteView.payEnabled) return;
    setValidationError((previous) =>
      previous === GETTING_DELIVERY_PRICE || previous === GETTING_ORDER_PRICE ? null : previous,
    );
  }, [quoteView.payEnabled]);
  // D-01: the store is not linked to a partner branch, so the server will
  // always refuse to create a gateway order. Keep PAY disabled instead of
  // inviting a retry that cannot succeed.
  const [orderingUnavailable, setOrderingUnavailable] = React.useState(false);
  // The refusal belongs to the payment path that earned it. A method switch is
  // a new path, so clear it rather than leaving PAY dead forever.
  React.useEffect(() => setOrderingUnavailable(false), [paymentMethod]);
  const [authSheetOpen, setAuthSheetOpen] = React.useState(false);
  // Kitchen-hours gate: PAY must lock itself at 23:00 IST even if this screen
  // has been sitting open since noon (the hook re-checks on tick + focus).
  const kitchen = useKitchenHours();
  // Owner decision 2026-11-25 (#1): the delivery tip is HIDDEN at launch. There
  // is no tip row and no tip in "To Pay"; every order/payment payload pins it
  // off too (see OrderRepository/PaymentRepository). A legacy persisted value
  // is simply ignored, never displayed and never charged.
  const [remainingLockSeconds, setRemainingLockSeconds] = React.useState<number | null>(null);

  // Interrupted-payment recheck on mount/reload: promote any mobile/UPI
  // redirect callback or surviving OS-kill modal breadcrumb FIRST, then read
  // the SERVER (or re-verify a surviving gateway return) once per account and
  // release the guard only on proof of non-capture. Unknown/unverified keep it.
  React.useEffect(() => {
    const uid = user?.id ?? null;
    if (!hydrated || !isBootstrapped || !isAuthenticated || !uid) {
      if (!uid) mountRecheckStartedFor.current = null;
      return;
    }
    if (mountRecheckStartedFor.current === uid) return;
    const existingRecord = loadPaymentReconciliation(uid);
    const existingPending = paymentRepository.loadPendingGatewayResult?.(uid) ?? null;
    const liveCart =
      typeof useCartStore.getState === "function" ? useCartStore.getState() : { lines, promo };
    const basketHash = computeBasketHash(liveCart.lines, liveCart.promo?.code ?? null);
    const pendingInternalOrderId =
      typeof (orderRepository as { pendingOnlineOrderId?: () => string | null })
        ?.pendingOnlineOrderId === "function"
        ? orderRepository.pendingOnlineOrderId()
        : null;
    const promoted = bootstrapInterruptedPayment({
      uid,
      basketHash,
      pendingInternalOrderId,
      storeInternalOrderId:
        existingRecord?.internalOrderId ?? usePaymentStore.getState().internalOrderId,
      hasPendingResult: Boolean(existingPending),
      hasActiveReconciliation: Boolean(existingRecord && !existingRecord.finalizedOrderId),
      persistPendingResult: (targetUid, result, hash) => {
        paymentRepository.persistPendingGatewayResult?.(targetUid, result, hash);
      },
    });
    if (promoted) {
      usePaymentStore
        .getState()
        .setReconciliation(
          true,
          "PAYMENT_SYNC_PENDING",
          promoted.internalOrderId,
          promoted.gatewayOrderId,
          basketHash,
        );
      setPaymentStatus("waiting");
      const copy = describePaymentRecovery("PAYMENT_SYNC_PENDING");
      setPaymentFailure({
        code: "PAYMENT_SYNC_PENDING",
        message: copy.body,
        retryable: false,
        ...(promoted.kind === "redirect" ? { paymentId: promoted.paymentResult.paymentId } : {}),
      });
    }
    const record = loadPaymentReconciliation(uid);
    if (!record || record.finalizedOrderId) return;
    mountRecheckStartedFor.current = uid;
    void recheckInterruptedPayment(
      uid,
      promoted?.kind === "redirect"
        ? {
            pendingGatewayOverride: promoted.paymentResult,
            isLiveRedirect: true,
          }
        : undefined,
    );
    // The helper reads live stores; hydration and auth identity are the triggers.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hydrated, isBootstrapped, isAuthenticated, user?.id]);

  // Legacy notes must be reviewed before money can move - including on a
  // direct /checkout deep link. That covers BOTH an oversized inherited order
  // note AND per-item notes carried by the current cart: neither is deleted or
  // silently passed through.
  const linesWithLegacyNotes = lines.filter((line) => (line.notes ?? "").trim().length > 0);
  const legacyNotesPending = hasUnreviewedLegacyNotes(legacyOrderNotes, lines);
  // The two review reasons read differently to the customer, so the alert
  // below must not claim "longer than 240 characters" for an item note.
  const legacyDraftPending = (legacyOrderNotes ?? "").trim().length > 0;
  const lineNotesPending = linesWithLegacyNotes.length > 0;

  // Outlet/account lifecycle fence for the note draft (shared with the cart).
  const uid = user?.id ?? null;
  const storeId = activeStore?.id ?? null;
  React.useEffect(() => {
    useCheckoutStore.getState().bindNotesScope(uid, storeId);
  }, [uid, storeId]);

  // 10-Minute Price Lock Countdown Timer (honest: no lock => no banner).
  // When it reaches zero the banner is cleared, not left at 00:00 claiming a
  // lock that no longer exists.
  React.useEffect(() => {
    if (!priceLockExpiresAt) {
      setRemainingLockSeconds(null);
      return;
    }
    const tick = () => {
      const remaining = Math.max(0, Math.floor((priceLockExpiresAt - Date.now()) / 1000));
      if (remaining <= 0) {
        setRemainingLockSeconds(null);
        return false;
      }
      setRemainingLockSeconds(remaining);
      return true;
    };
    if (!tick()) return;
    const interval = setInterval(() => {
      if (!tick()) clearInterval(interval);
    }, 1000);
    return () => clearInterval(interval);
  }, [priceLockExpiresAt]);

  const formatCountdown = (seconds: number) => {
    const m = Math.floor(seconds / 60);
    const s = seconds % 60;
    return `${m.toString().padStart(2, "0")}:${s.toString().padStart(2, "0")}`;
  };

  // Mount-time reprice against the living menu (see `pricesVerified`). Until it
  // answers, the bill is not computed at all, so no stale figure can become
  // payable; a failed check is an error state with a retry, never a licence to
  // charge the cached price.
  //
  // The line snapshot is read through a ref so the gate fires once per mount /
  // retry instead of re-running on every quantity tap.
  const linesRef = React.useRef(lines);
  linesRef.current = lines;
  React.useEffect(() => {
    if (!hydrated) return;
    if (linesRef.current.length === 0 && !persistHydrated) return;
    let active = true;
    const verifyPrices = (
      cartRepository as {
        validateAndRefreshPriceLock?: () => Promise<
          ApiResult<{ revalidated: boolean; messages: string[] }>
        >;
      }
    ).validateAndRefreshPriceLock;
    // An empty basket has nothing to verify, and
    // `validateAndRefreshPriceLock` answers `revalidated: false` for it — which
    // the effect below would record as a failed re-check and leave the bill
    // blocked once lines arrive. Route tests also replace the repository with a
    // partial double; with nothing to verify, the surfaces below keep their
    // previous behaviour.
    if (linesRef.current.length === 0 || typeof verifyPrices !== "function") {
      setPricesVerified(true);
      return;
    }
    setPricesVerified(false);
    setRepriceFailed(false);
    const failReprice = (reason: unknown) => {
      console.error("[checkout] price re-check failed:", reason);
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

  const recompute = React.useCallback(async () => {
    const res = await cartRepository.calculateTotals();
    if (res.success) {
      setTotals(res.data);
      setTotalsFailed(false);
    } else {
      // M3 fail-closed: a stale bill priced for the previous fulfillment /
      // promo must not stay on screen behind a live PAY. Log the raw failure
      // (never customer copy) and drop the stale totals.
      console.error("[checkout] totals recompute failed:", res.error);
      setTotalsFailed(true);
      setTotals(null);
    }
  }, []);

  React.useEffect(() => {
    if (!hydrated || !pricesVerified) return;
    void recompute();
  }, [hydrated, pricesVerified, lines, fulfillment, promo, recompute, feesState]);

  const rawGrandTotal = totals?.grandTotal ?? 0;
  // A total accepted against one BASKET must not survive an edit to that basket
  // (add/remove an item, change quantity, switch fulfillment, apply/remove a
  // promo). The quote id only changes for delivery, so a takeaway/dine-in
  // acceptance lived forever and the sticky bar kept showing a superseded
  // figure. Key the acceptance to the basket itself.
  const basketSignature = React.useMemo(
    () =>
      JSON.stringify({
        lines: lines.map((line) => [line.lineId ?? line.id, line.quantity]),
        fulfillment,
        promo: promo?.code ?? null,
      }),
    [lines, fulfillment, promo],
  );
  const acceptedSignature = React.useRef<string | null>(null);
  React.useEffect(() => {
    if (acceptedServerTotal === null) {
      acceptedSignature.current = null;
      return;
    }
    if (acceptedSignature.current === null) {
      acceptedSignature.current = basketSignature;
      return;
    }
    if (acceptedSignature.current !== basketSignature) {
      acceptedServerAmount.current = null;
      acceptedSignature.current = null;
      setAcceptedServerTotal(null);
    }
  }, [acceptedServerTotal, basketSignature]);
  // Owner decision 2026-11-25 (#1): the delivery tip is HIDDEN at launch, so
  // "To Pay" is the server's own total and carries no tip.
  // Once the customer accepts a reprice, the accepted server total is the
  // amount both the CTA and the gateway charge. The old code only used it in
  // the sticky bar, so the button and bill kept the superseded figure.
  const finalPayable = Math.max(0, acceptedServerTotal ?? rawGrandTotal);
  // Gap between the accepted server total and the itemised rows (which price
  // the local bill). It is rendered as its own row so the breakdown reconciles
  // to the To Pay figure instead of showing a superseded subtotal sum.
  const acceptedDelta =
    totals !== null && acceptedServerTotal !== null
      ? round2(acceptedServerTotal - totals.grandTotal)
      : 0;
  // No amount may be presented, and no payment may start, until the bill is
  // computed from VERIFIED line prices and the computation itself succeeded.
  const billBlocked = totals === null || totalsFailed || repriceFailed || !pricesVerified;
  const postAuthCartSignature = React.useMemo(
    () =>
      JSON.stringify({
        lines: lines.map((line) => [
          line.lineId ?? line.id,
          line.productId,
          line.quantity,
          line.unitPrice,
        ]),
        fulfillment,
        promo: promo?.code ?? null,
        storeId: activeStore?.id ?? null,
      }),
    [lines, fulfillment, promo, activeStore?.id],
  );
  const postAuthCartSignatureRef = React.useRef(postAuthCartSignature);
  postAuthCartSignatureRef.current = postAuthCartSignature;
  React.useEffect(() => {
    if (!pendingPostAuthSubmit) return;
    if (
      pendingPostAuthBasketRef.current !== null &&
      pendingPostAuthBasketRef.current !== postAuthCartSignature
    ) {
      clearPendingPostAuthSubmit();
    }
  }, [pendingPostAuthSubmit, postAuthCartSignature, clearPendingPostAuthSubmit]);
  React.useEffect(() => {
    const wasAuthenticated = prevAuthenticatedRef.current;
    prevAuthenticatedRef.current = isAuthenticated;
    if (wasAuthenticated && !isAuthenticated && pendingPostAuthSubmit) {
      clearPendingPostAuthSubmit();
    }
  }, [isAuthenticated, pendingPostAuthSubmit, clearPendingPostAuthSubmit]);
  const isDeliveryOrder = fulfillment === "delivery";
  React.useEffect(() => {
    if (!pendingPostAuthSubmit || !pendingPostAuthRef.current) return;
    if (!hydrated) return;
    if (quoteView.status === "error" || quoteView.status === "unserviceable") {
      clearPendingPostAuthSubmit();
      return;
    }
    if (isDeliveryOrder && (addressLoadState === "error" || (addressSettled && !selectedAddress))) {
      clearPendingPostAuthSubmit();
      return;
    }
    if (!isAuthenticated || !quoteView.payEnabled || billBlocked) return;
    if (isDeliveryOrder && addressLoad.loading) return;
    clearPendingPostAuthSubmit();
    void handlePlaceOrderRef.current();
  }, [
    pendingPostAuthSubmit,
    hydrated,
    isAuthenticated,
    quoteView.status,
    quoteView.payEnabled,
    billBlocked,
    isDeliveryOrder,
    addressLoad.loading,
    addressLoadState,
    addressSettled,
    selectedAddress,
    clearPendingPostAuthSubmit,
  ]);
  // Owner decision 2026-11-26: delivery is Razorpay-only. Counter cash keeps
  // the branch switch/ceiling from the quote; the create route re-checks it.
  const codAvailability = cashOnDeliveryAvailability(
    feesState,
    totals ? Math.round(finalPayable * 100) : null,
    fulfillment,
  );
  // Never leave a customer on a tender the branch refuses: switch the selection
  // back to online as soon as the server says cash is unavailable for this bill.
  // Declared before the loading/empty early returns so hook order is stable.
  React.useEffect(() => {
    if (!codAvailability.allowed && paymentMethod === "cash") {
      setPaymentMethod("upi");
    }
  }, [codAvailability.allowed, paymentMethod, setPaymentMethod]);

  if (!hydrated) {
    return (
      <AppShell title="Checkout" backTo="/cart" showTabs={false} showTopBar>
        <div className="mx-auto max-w-[520px] p-4 space-y-4">
          <Skeleton className="h-24 w-full rounded-2xl" />
          <Skeleton className="h-32 w-full rounded-2xl" />
          <Skeleton className="h-40 w-full rounded-2xl" />
        </div>
      </AppShell>
    );
  }

  if (lines.length === 0) {
    return (
      <AppShell title="Checkout" backTo="/cart" showTabs={false} showTopBar>
        <EmptyState
          icon={<ShoppingBag className="h-8 w-8 text-primary" />}
          title="Your cart is empty"
          description="Add items from the menu before checking out."
          actionLabel="Browse menu"
          onAction={() => navigate({ to: "/menu" })}
        />
      </AppShell>
    );
  }

  const isDelivery = fulfillment === "delivery";
  const isTakeaway = fulfillment === "takeaway";
  const isDineIn = fulfillment === "dinein";
  // Fail closed when the persisted mode is missing or the selected outlet does
  // not offer it (legacy cache, deep link, or a menu switch that landed while
  // checkout was open). No preflight/order/payment may run on a guessed mode.
  const fulfillmentSupported =
    !!activeStore && !!fulfillment && storeSupportsFulfillment(activeStore, fulfillment);
  const fulfillmentBlockMessage = !activeStore
    ? "Select an outlet to continue."
    : !fulfillment
      ? "Choose how you'd like your order: delivery, takeaway or dine-in."
      : "This outlet is not offering your selected order type right now.";

  // An unlinked outlet refuses ONLINE payment only. Cash/Pay-at-counter is a
  // different path and must stay offerable once the customer switches to it;
  // switching back to online re-offers the attempt (the server answers again).
  const onlineOrderingUnavailable = orderingUnavailable && paymentMethod !== "cash";
  // The pay CTA stays in the tab order while blocked: a native `disabled`
  // button is unfocusable and its `title` reason is unreachable to keyboard
  // and touch AT. `aria-disabled` plus an associated reason keeps the block
  // perceivable while the click guard below makes it a no-op. Ordering
  // itself still gates on exactly the same conditions.
  const placeOrderBlocked =
    terminalOrderId !== null ||
    busy ||
    pendingPostAuthSubmit ||
    !isOnline ||
    billBlocked ||
    !kitchen.isOpen ||
    reconciliationPending ||
    legacyNotesPending ||
    onlineOrderingUnavailable ||
    !fulfillmentSupported ||
    // Address-load failure: classifyAddressLoad ranks "error" above a stale
    // cached list, so a failed read must block PAY even when a cached
    // selected address (and a quote priced against it) is still on screen.
    (isDelivery && addressLoadState === "error") ||
    (isAuthenticated && !quoteView.payEnabled);
  const placeOrderBlockReason =
    terminalOrderId !== null
      ? `Order ${terminalOrderId} placed — do not pay again`
      : !fulfillmentSupported
        ? !fulfillment
          ? "Choose a fulfillment method"
          : fulfillmentBlockMessage
        : onlineOrderingUnavailable
          ? "This outlet isn't taking online orders yet."
          : !isAuthenticated
            ? "Sign in to continue"
            : isDelivery && addressLoadState === "error"
              ? (addressLoad.error ?? ADDRESS_LOAD_FAILED_COPY)
              : !quoteView.payEnabled
                ? (quoteView.message ?? "Getting delivery price")
                : reconciliationPending
                  ? "We are confirming your payment — please do not pay again"
                  : legacyNotesPending
                    ? "Review your saved cooking note in the cart first"
                    : !kitchen.isOpen
                      ? kitchenClosedMessage(kitchen)
                      : !isOnline
                        ? "Back online to place your order"
                        : repriceFailed
                          ? "Couldn't re-check today's prices — retry above"
                          : totalsFailed
                            ? "Couldn't compute your bill — retry above"
                            : totals === null
                              ? "Bill is still being computed"
                              : undefined;
  // R8: the server refused the payment because the courier quote was missing or
  // had expired. Re-quote the CURRENT address, then surface the updated figure
  // through the existing price dialog — never open Razorpay on the stale one.
  async function recoverFromQuoteRefusal(submittedScope: CompletionScope | null) {
    const displayed = totals?.grandTotal ?? null;
    const next = await refreshQuote();
    const recomputed = await cartRepository.calculateTotals();
    // R5-B2: this re-quote belongs to the submission that earned the refusal.
    // A cart/note/outlet/session change while it was pending must not publish
    // a price the customer never saw or re-enter payment on newer state.
    if (!submittedScope || !ownsGuard(submittedScope) || !isCompletionScopeValid(submittedScope)) {
      // Retire our own guard (no-op when a newer submission owns it) so busy
      // can never stick on this terminal exit.
      if (submittedScope) releaseGuard(submittedScope);
      return;
    }
    if (next.status !== "ready" || !recomputed.success) {
      releaseGuard(submittedScope);
      const message =
        next.status === "unserviceable"
          ? "Delivery isn't available to this address"
          : "We couldn't get an updated delivery price. Please try again.";
      setValidationError(message);
      toast.error(message);
      return;
    }
    setTotals(recomputed.data);
    setTotalsFailed(false);
    // A new quote invalidates any earlier acceptance — both stores, so the
    // payable and the sticky bar cannot keep showing the superseded total.
    acceptedServerAmount.current = null;
    setAcceptedServerTotal(null);
    if (displayed !== null && recomputed.data.grandTotal !== displayed) {
      releaseGuard(submittedScope);
      setRepricePrompt({ displayed, authoritative: recomputed.data.grandTotal });
      return;
    }
    // Release BEFORE re-entering: the fresh submission must be able to bind
    // the guard, and the refusal's submission retires here rather than at
    // the call site so ownership survives the re-quote awaits above.
    releaseGuard(submittedScope);
    void handlePlaceOrderRef.current();
  }

  /**
   * Release/recheck path for an interrupted gateway payment (modal dismissal
   * or a reload that lost the callback). The durable reconciliation record
   * blocks PAY; it may be released ONLY by proof that nothing was captured:
   *
   *  - a surviving gateway return (paymentId + signature) is re-verified by
   *    the SERVER and a verified outcome is finalized;
   *  - without one, the server ORDER is read and the shared proof
   *    ({@link isServerOrderProvenUncaptured}) must hold: a failed payment with
   *    no money marker, or a terminal/cancelled order whose payment carries no
   *    capture, authorization, payment id or reconciliation marker.
   *
   * Unknown, unreadable, pending, authorized or paid outcomes keep the guard.
   * Also used by the recovery panel's "Check payment status" action; manual
   * and background runs have separate no-double-fire refs so a slow background
   * recheck never blocks the customer's explicit check button.
   */
  async function recheckInterruptedPayment(
    recheckUid: string,
    opts?: {
      manual?: boolean;
      pendingGatewayOverride?: PaymentResult | null;
      isLiveRedirect?: boolean;
    },
  ): Promise<void> {
    const isManual = opts?.manual === true;
    const inFlightRef = isManual ? manualRecheckInFlight : recheckInFlight;
    if (inFlightRef.current === recheckUid) return;
    inFlightRef.current = recheckUid;
    if (isManual) setRecheckingPayment(true);
    const scope = captureCompletionScope();
    const liveCart =
      typeof useCartStore.getState === "function" ? useCartStore.getState() : { lines, promo };
    const liveBasketHash = computeBasketHash(liveCart.lines, liveCart.promo?.code ?? null);
    const liveCartEmpty = isBasketEmpty(liveCart.lines);
    try {
      const record = loadPaymentReconciliation(recheckUid);
      if (!record || record.finalizedOrderId) return;
      const reason: RecoveryReason = isRecoveryReason(record.reason)
        ? record.reason
        : "PAYMENT_SYNC_PENDING";
      const pending =
        opts?.pendingGatewayOverride ??
        paymentRepository.loadPendingGatewayResult?.(recheckUid) ??
        null;

      if (pending) {
        // One verify+finalize per gateway return across tabs: the claim is
        // keyed on the proof both tabs read and held through finalization. A
        // losing tab waits for the winner's published order id instead of
        // posting a duplicate verify.
        const claimOutcome = await acquirePaymentVerifyClaim(
          recheckUid,
          verifyClaimScopeId(pending),
          { waitMs: PAYMENT_VERIFY_WAIT_MS },
        );
        if (!isSameAccountIdentity(scope)) {
          if (claimOutcome.status === "acquired") claimOutcome.claim.release();
          return;
        }
        if (claimOutcome.status === "busy") {
          setPaymentStatus("waiting");
          const message =
            "Payment received. Another tab is confirming it; this screen updates when that finishes. Do not pay again.";
          setPaymentFailure({
            code: "PAYMENT_SYNC_PENDING",
            message,
            retryable: false,
            paymentId: pending.paymentId,
          });
          toast.info("Confirming payment in another tab", { description: message });
          return;
        }
        let verifyClaim: PaymentVerifyClaim | null =
          claimOutcome.status === "acquired" ? claimOutcome.claim : null;
        // Another tab already finalized while we waited: adopt, never verify.
        let finalizedOrderId: string | null =
          claimOutcome.status === "finalized" ? claimOutcome.orderId : null;
        try {
          if (!finalizedOrderId) {
            // The success callback DID arrive: re-run the server verification
            // with the exact persisted proof instead of trusting local state.
            let verify: Awaited<ReturnType<typeof paymentRepository.verifyPayment>> | undefined;
            try {
              verify =
                typeof paymentRepository.reverifyPendingGatewayReturn === "function"
                  ? await paymentRepository.reverifyPendingGatewayReturn(recheckUid)
                  : await paymentRepository.verifyPayment({
                      orderId: pending.orderId,
                      paymentId: pending.paymentId,
                      signature: pending.signature,
                      method: pending.method,
                      internalOrderId: pending.internalOrderId ?? undefined,
                    });
            } catch {
              verify = undefined;
            }
            if (!isSameAccountIdentity(scope)) return;
            // No answer: keep the proof and the guard for support/re-login.
            if (!verify) return;
            const outcome = resolveVerifyOutcome({
              verify,
              internalOrderId: pending.internalOrderId ?? record.internalOrderId,
              gatewayOrderId: pending.orderId ?? record.gatewayOrderId,
              paymentId: pending.paymentId,
            });
            if (outcome.kind === "uncaptured") {
              paymentRepository.clearPendingGatewayResult?.(recheckUid);
              clearPaymentReconciliation(recheckUid);
              usePaymentStore.getState().clearReconciliation();
              setPaymentStatus("failed");
              setPaymentFailure({
                code: outcome.code,
                message: outcome.message,
                retryable: outcome.retryable,
                paymentId: outcome.paymentId ?? pending.paymentId,
              });
              return;
            }
            // Reconciliation/unknown: keep both records; never re-arm PAY.
            if (outcome.kind !== "verified") return;
            const created = await orderRepository.finalizePaidOrder({
              confirmedOrderId: pending.internalOrderId ?? outcome.verification.confirmedOrderId,
              transactionId: pending.paymentId,
            });
            if (!isSameAccountIdentity(scope)) return;
            // Paid but not finalized: keep the guard, the proof still reconciles.
            if (!created.success) return;
            finalizedOrderId = created.data.id;
            // Publish before releasing so a waiting tab adopts this result.
            verifyClaim?.release(finalizedOrderId);
            verifyClaim = null;
          }
          if (!finalizedOrderId) return;
          paymentRepository.clearPendingGatewayResult?.(recheckUid);
          const pendingBasketHash =
            "basketHash" in pending ? (pending.basketHash ?? null) : null;
          const paidBasketHash = pendingBasketHash ?? record.basketHash ?? liveBasketHash;
          const samePaidBasket =
            !liveCartEmpty && (pendingBasketHash == null || liveBasketHash === pendingBasketHash);
          // True when this tab adopted another tab's finalization instead of
          // performing it: that tab already navigated, so this one must not.
          const adopted = claimOutcome.status === "finalized";
          if (samePaidBasket && opts?.isLiveRedirect === true && !adopted) {
            // Live UPI/mobile redirect returning to /checkout for the basket
            // that was just paid: clear the cart and finish straight to tracking
            // instead of leaving the customer stranded with "already paid".
            clearPaymentReconciliation(recheckUid);
            usePaymentStore.getState().clearReconciliation();
            setPaymentStatus("success");
            void cartRepository.clear();
            void navigate({
              to: "/orders/$orderId/track",
              params: { orderId: finalizedOrderId },
              replace: true,
            });
            return;
          }
          if (samePaidBasket) {
            // The order is finalized but its basket still sits in the cart:
            // convert the proof into a paid-basket marker so it can never be
            // paid a second time.
            persistPaymentReconciliation(recheckUid, {
              internalOrderId: finalizedOrderId,
              gatewayOrderId: pending.orderId,
              reason,
              basketHash: paidBasketHash,
              finalizedOrderId,
              paymentId: pending.paymentId,
            });
            usePaymentStore
              .getState()
              .setReconciliation(
                true,
                reason,
                finalizedOrderId,
                pending.orderId,
                paidBasketHash,
                finalizedOrderId,
              );
            setTerminalOrderId(finalizedOrderId);
            setPaymentStatus("success");
            const message = `Order ${finalizedOrderId} was already paid. Your cart still holds that basket, so it cannot be paid again — open your orders, then clear or change the cart.`;
            setValidationError(message);
            toast.success("Earlier order paid", { description: message });
            return;
          }
          clearPaymentReconciliation(recheckUid);
          usePaymentStore.getState().clearReconciliation();
          setPaymentStatus("success");
          if (!liveCartEmpty) {
            // A genuinely new basket is kept untouched; this mount stays blocked.
            setTerminalOrderId(finalizedOrderId);
            const message = `Order ${finalizedOrderId} was paid. Your cart is kept unchanged — open your orders, then start a fresh checkout.`;
            setValidationError(message);
            toast.success("Earlier order paid", { description: message });
            return;
          }
          if (adopted) {
            // The finalizing tab already navigated to the order; adopting the
            // result here must not navigate this tab a second time.
            setTerminalOrderId(finalizedOrderId);
            return;
          }
          void cartRepository.clear();
          void navigate({
            to: "/orders/$orderId/track",
            params: { orderId: finalizedOrderId },
            replace: true,
          });
          return;
        } finally {
          verifyClaim?.release();
        }
      }

      // No gateway proof survived: ask the shared recheck. A strict fresh
      // server order read runs first; only when it does not already prove
      // non-capture (or paid) does the server gateway recheck
      // (`/payments/recheckPayment`) run. `uncaptured` still requires a second
      // strict fresh order read proving `isServerOrderProvenUncaptured`.
      const internalId = record.internalOrderId ?? usePaymentStore.getState().internalOrderId;
      if (!internalId) return;
      const recheckResult = await recheckDraftPayment({
        internalOrderId: internalId,
        shouldContinue: () => isSameAccountIdentity(scope),
      });
      if (!isSameAccountIdentity(scope)) return;

      if (recheckResult.kind === "uncaptured") {
        clearPaymentReconciliation(recheckUid);
        usePaymentStore.getState().clearReconciliation();
        // Re-arm Pay cleanly: release a same-account in-flight submission so
        // `busy` and the synchronous `placeOrderInFlight` ref both drop.
        const activeAtRelease = activeSubmission.current;
        if (activeAtRelease && activeAtRelease.uid === recheckUid) {
          releaseGuard(activeAtRelease);
        } else {
          setBusy(false);
        }
        setPaymentStatus("failed");
        setPaymentFailure({
          code: "USER_CANCELLED",
          message: "Payment not completed — you can try again.",
          retryable: true,
        });
        toast.info("Payment not completed — you can try again.");
        return;
      }

      if (recheckResult.kind === "paid") {
        // Server confirmed capture: finalize against server truth and follow
        // the existing paid-recovery handling (never re-offer the paid basket).
        let created: Awaited<ReturnType<typeof orderRepository.finalizePaidOrder>> | undefined;
        try {
          created = await orderRepository.finalizePaidOrder({
            confirmedOrderId: recheckResult.orderId,
          });
        } catch {
          created = undefined;
        }
        if (!isSameAccountIdentity(scope)) return;
        // Paid but not finalized yet: keep the guard, reconciliation retries.
        if (!created?.success) return;

        const finalizedOrderId = created.data.id;
        const paidBasketHash = record.basketHash ?? liveBasketHash;
        const samePaidBasket =
          !liveCartEmpty && (record.basketHash == null || liveBasketHash === record.basketHash);
        const activeAtPaid = activeSubmission.current;
        if (activeAtPaid && activeAtPaid.uid === recheckUid) releaseGuard(activeAtPaid);
        else setBusy(false);
        if (samePaidBasket) {
          persistPaymentReconciliation(recheckUid, {
            internalOrderId: finalizedOrderId,
            gatewayOrderId: record.gatewayOrderId,
            reason,
            basketHash: paidBasketHash,
            finalizedOrderId,
            paymentId: record.paymentId ?? null,
          });
          usePaymentStore
            .getState()
            .setReconciliation(
              true,
              reason,
              finalizedOrderId,
              record.gatewayOrderId,
              paidBasketHash,
              finalizedOrderId,
            );
          setTerminalOrderId(finalizedOrderId);
          setPaymentStatus("success");
          return;
        }
        clearPaymentReconciliation(recheckUid);
        usePaymentStore.getState().clearReconciliation();
        setPaymentStatus("success");
        if (!liveCartEmpty) {
          setTerminalOrderId(finalizedOrderId);
          const message = `Order ${finalizedOrderId} was paid. Your cart is kept unchanged — open your orders, then start a fresh checkout.`;
          setValidationError(message);
          toast.success("Earlier order paid", { description: message });
          return;
        }
        void cartRepository.clear();
        void navigate({
          to: "/orders/$orderId/track",
          params: { orderId: finalizedOrderId },
          replace: true,
        });
      }
      // kind === "pending": keep the guard and the recovery panel.
    } finally {
      // Only this run may retire its own guard: a newer account's recheck must
      // not be released (or its spinner hidden) by an older run settling late.
      if (inFlightRef.current === recheckUid) {
        inFlightRef.current = null;
        if (isManual) setRecheckingPayment(false);
      }
    }
  }

  // Hoisted so the ref-sync effect also runs safely on the initial skeleton
  // render, which returns before the checkout body is initialized.
  async function handlePlaceOrder(cash?: {
    attemptId: string;
    acceptedTotalPaise: number;
    scope: CompletionScope | null;
  }) {
    setValidationError(null);
    setOrderingUnavailable(false);

    // These exits run BEFORE this invocation takes the re-entry guard, so the
    // guard may belong to a concurrent submission: never clear busy/in-flight
    // here. A caller that owns nothing has nothing to release.

    // Terminal once a real order was confirmed: no second PAY re-arms it.
    if (terminalOrderId) {
      const message = `Order ${terminalOrderId} was placed. Check your orders before paying again.`;
      setValidationError(message);
      toast.error("Order already placed", { description: message });
      return;
    }

    if (cashRetirementBlocked.current) {
      const message =
        "We couldn't safely update your payment method. Check your orders and try again.";
      setValidationError(message);
      toast.error("Could not place order", { description: message });
      return;
    }

    // Never place any order — least of all a zero-due one — on an unverified
    // bill. `finalPayable` defaults to 0 while totals are null/unverified, so
    // the zero-due branch below would otherwise mint a free order. The pay
    // button already gates this, but deferred calls (auth success, quote
    // recovery, reprice Continue) reach here through the ref without it.
    if (billBlocked) {
      const message = repriceFailed
        ? "Couldn't re-check today's prices — retry above"
        : totalsFailed
          ? "Couldn't compute your bill — retry above"
          : totals === null
            ? "Bill is still being computed"
            : "Prices are still being verified — please wait a moment before paying.";
      setValidationError(message);
      toast.error(message);
      return;
    }

    if (!fulfillmentSupported) {
      setValidationError(fulfillmentBlockMessage);
      return;
    }

    // Re-read the LIVE selection: the outlet or mode can change after mount
    // (another tab, the store sheet, a menu switch) without this screen
    // re-rendering. Authorising the rendered snapshot would place the order
    // under the wrong mode/outlet.
    const live = useStoreSelection.getState();
    if (live.activeStore?.id !== activeStore?.id || live.fulfillment !== fulfillment) {
      setValidationError("Your checkout details changed — review them before paying.");
      return;
    }
    if (
      !live.activeStore ||
      !live.fulfillment ||
      !storeSupportsFulfillment(live.activeStore, live.fulfillment)
    ) {
      setValidationError(
        live.fulfillment
          ? "Choose how you'd like your order: this outlet is not offering the selected order type."
          : "Choose how you'd like your order: delivery, takeaway or dine-in.",
      );
      return;
    }

    const uid = useAuthStore.getState().user?.id ?? null;
    const cartNow =
      typeof useCartStore.getState === "function" ? useCartStore.getState() : { lines, promo };
    releaseStalePaidBasketGuard(
      uid,
      computeBasketHash(cartNow.lines, cartNow.promo?.code ?? null),
      isBasketEmpty(cartNow.lines),
    );
    const pendingRecon =
      usePaymentStore.getState().reconciliationPending || !!loadPaymentReconciliation(uid);
    if (pendingRecon) {
      // No guard ownership here (see above): do not clear a concurrent
      // submission's busy/in-flight state.
      setPaymentStatus("waiting");
      toast.info("Payment already received — order sync pending", {
        description: "Do not pay again. We are reconciling your order.",
      });
      return;
    }

    // Belt-and-braces behind the disabled button: never fire Razorpay offline.
    if (!useAppConfig.getState().isOnline) {
      setValidationError("You are offline. Reconnect to place your order — your cart is saved.");
      return;
    }

    // Same for the kitchen window: a screen left open past 23:00 must not
    // send a payment for an order the kitchen can no longer accept.
    if (!kitchen.isOpen) {
      setValidationError(kitchenClosedMessage(kitchen));
      return;
    }

    // An unresolved oversized note (saved by an older build) blocks payment —
    // even on a direct /checkout entry with no cart visit. It is reviewed in
    // the cart; this screen never edits it.
    if (legacyNotesPending) {
      setValidationError(
        "A saved cooking note needs review before you can pay. Open the cart to shorten or discard it.",
      );
      return;
    }

    // Guest check -> In-place frictionless Auth Sheet
    if (!isAuthenticated) {
      void HapticService.selection();
      postAuthSucceededRef.current = false;
      setAuthSheetOpen(true);
      return;
    }

    // A lost response may already have created an order. Never switch tender
    // or start a parallel checkout while the other server attempt is unresolved.
    // A confirmed receipt observed here belongs to an EARLIER order. Its basket
    // hash excludes notes and it stores no note revision, so it cannot prove
    // ownership of the note draft on screen now. Track the recovery: the cash
    // success path still cleans the SAME basket, but leaves that draft alone.
    // Only a fresh submission owns the mark captured below.
    let confirmedRecovery = false;
    let recoveringZeroDue: boolean;
    let recoveringBasketMatches: boolean;
    try {
      // Keep the WHOLE observation. A confirmed receipt for an older basket is
      // proof of a DIFFERENT order: navigate to that exact id and touch nothing
      // else — no hydration/replay POST, no cart/note cleanup, no tender change.
      // The newer checkout stays exactly as the customer left it.
      const pendingAttempt = orderRepository.pendingCashAttempt();
      if (pendingAttempt?.record.confirmed) {
        confirmedRecovery = true;
        if (!pendingAttempt.matchesBasket) {
          void navigate({
            to: "/orders/$orderId/track",
            params: { orderId: pendingAttempt.record.orderId },
            replace: true,
          });
          return;
        }
      }
      const cashPending = pendingAttempt?.record ?? null;
      // P1: an UNCONFIRMED attempt for a DIFFERENT basket must never be
      // implicitly replayed — its success would be authorised by this fresh
      // scope, clearing the current cart for the old order. An explicit
      // PRICE_CHANGED continuation (`cash` arg, scope already validated) is
      // exempt. Provably never-sent / proven-no-write attempts fall through:
      // the repository retires them under the account lock and starts a new
      // attempt for the live basket. Anything outcome-unknown is refused
      // here with honest copy instead of placing either basket.
      if (
        pendingAttempt &&
        !pendingAttempt.record.confirmed &&
        !pendingAttempt.matchesBasket &&
        !cash &&
        paymentMethod === "cash" &&
        !canRetireUnconfirmedForNewBasket(
          pendingAttempt.record,
          typeof orderRepository.currentBasketHash === "function"
            ? orderRepository.currentBasketHash()
            : undefined,
        )
      ) {
        const message =
          "Your previous cash checkout is still being confirmed for a different basket. Check your orders before placing this order — please don't pay again for that basket.";
        setValidationError(message);
        toast.error("Previous checkout still confirming", { description: message });
        return;
      }
      recoveringZeroDue = cashPending?.request.zeroDueOnly === true;
      recoveringBasketMatches = pendingAttempt?.matchesBasket === true;
      if (paymentMethod !== "cash" && ((cashPending && !cashPending.request.zeroDueOnly) || cash)) {
        setValidationError("Finish your previous checkout before changing payment method.");
        return;
      }
    } catch {
      setValidationError("We couldn't check your previous checkout. Please try again.");
      return;
    }

    // Deferred calls (auth retry, reprice Continue, quote recovery) bypass
    // the button's blocked state, so re-check here: a failed address read
    // must never pay against a stale cached address.
    if (isDelivery && addressLoadState === "error") {
      const message = addressLoad.error ?? ADDRESS_LOAD_FAILED_COPY;
      setValidationError(message);
      toast.error(message);
      return;
    }

    if (isDelivery && !selectedAddress) {
      setValidationError("Please select or add a delivery address.");
      toast.error("Please add a delivery address.");
      void navigate({ to: "/profile/addresses" });
      return;
    }

    // Loop: dine-in without a table number used to sail through, and KDS
    // rendered a fabricated "Table 01" (food misrouted). Require it.
    if (isDineIn && !tableNumber.trim()) {
      setValidationError("Please enter your table number so the kitchen knows where to serve.");
      toast.error("Table number is required for dine-in.");
      return;
    }

    // Geofence check if Delivery mode. NaN coords used to sail through:
    // `NaN > radius` is false, so corrupt addresses bypassed the zone block.
    // Loop 34/120: a missing pin no longer fabricates a nearby point
    // (store + 0.015 auto-passed) — unverifiable location blocks delivery
    // with a re-pin prompt instead of a fake pass.
    if (isDelivery && selectedAddress && activeStore) {
      const userLat = Number(selectedAddress.lat);
      const userLng = Number(selectedAddress.lng);
      const storeLat = Number(activeStore.lat);
      const storeLng = Number(activeStore.lng);
      if (![userLat, userLng, storeLat, storeLng].every(Number.isFinite)) {
        setValidationError(
          "This address has no verified location. Open Manage Addresses above, edit this address, and drag the pin on the map to verify it.",
        );
        toast.error("Address location is missing. Re-pin it on the map from Manage Addresses.");
        return;
      }
      const dist = calculateHaversineKm(userLat, userLng, storeLat, storeLng);
      const docRadiusKm = activeStore.deliveryRadiusKm;
      if (dist > (docRadiusKm ?? DEFAULT_DELIVERY_RADIUS_KM)) {
        setValidationError(
          `This address is ${dist.toFixed(1)} km away, which exceeds ${docRadiusKm != null ? `our ${docRadiusKm} km delivery zone` : "our delivery zone"}. Please switch to Takeaway.`,
        );
        toast.error("Address is outside delivery range.");
        return;
      }
    }

    // R8: PAY is gated on a live server quote for THIS order type — cash
    // included, because the courier fee is part of what the customer owes.
    // Read fresh from the store: the screen may have sat open past expiry.
    const quoteNow = deliveryQuoteView({
      state: useCheckoutStore.getState().checkoutFees,
      fulfillment,
      hasAddress: Number.isFinite(selectedAddress?.lat) && Number.isFinite(selectedAddress?.lng),
      // P3-3: never pay against a quote minted for another store.
      storeId: activeStore?.id ?? null,
    });
    if (!quoteNow.payEnabled) {
      // Idle/loading is the expected pre-quote state, not a failure. Ask for a
      // fresh quote and tell the customer plainly; painting the pending copy
      // into the red error banner made a healthy checkout look broken.
      if (quoteNow.status === "idle" || quoteNow.status === "loading") {
        void refreshQuote();
        toast.info("We're still getting the delivery price. Tap Pay again in a moment.");
        return;
      }
      const message = quoteNow.message ?? "We couldn't get a delivery price. Please try again.";
      setValidationError(message);
      toast.error(message);
      if (quoteNow.canRetry) {
        void refreshQuote();
      }
      return;
    }

    // Sync re-entry guard (see declaration): a second tap before re-render
    // must not create a second order.
    if (placeOrderInFlight.current) return;
    setBusy(true);
    placeOrderInFlight.current = true;

    // Capture the note draft BEFORE any async work. A draft written after this
    // instant (same account and outlet included) is NEWER and must survive the
    // completion of this order.
    const notesDraftMark = useCheckoutStore
      .getState()
      .captureNotesDraft(
        useAuthStore.getState().user?.id ?? null,
        useStoreSelection.getState().activeStore?.id ?? null,
      );
    // R5-B2: in-memory identity of THIS submission, captured before any await.
    // Every online completion effect rechecks it against the live cart, draft,
    // outlet and account lifetime so a late reply cannot act for a newer
    // checkout. Cash/zero keep their own B1 scope gates below.
    const submittedScope = captureCompletionScope();
    // R5-B4: from here on this exact scope owns the guard until a newer
    // submission replaces it, even while awaits are pending.
    activeSubmission.current = submittedScope;

    // 1. Cart preflight validation
    const validation = await cartRepository.validateCart();
    if (!validation.success || !validation.data.valid) {
      if (!ownsGuard(submittedScope)) return;
      releaseGuard(submittedScope);
      // Curated cart-issue copy passes through; the failure branch is typed
      // raw-capable (CartRepository), so it is logged + mapped, never shown.
      if (!validation.success)
        console.error("[checkout] cart validation failed:", validation.error);
      const msg = validation.success
        ? (validation.data.issues[0]?.message ?? "Some items in your cart are no longer available.")
        : toUserMessage(validation.error);
      setValidationError(msg);
      toast.error(msg);
      return;
    }

    // A Continue replay belongs to the submission that earned the prompt.
    // Revalidate that ORIGINAL scope after the preflight await: a cart/note or
    // session change while it was pending must block the older replay request
    // and preserve the newer state. No POST has happened yet.
    if (cash && (!cash.scope || !isCompletionScopeValid(cash.scope))) {
      if (!ownsGuard(submittedScope)) return;
      releaseGuard(submittedScope);
      const message =
        "Your checkout changed while the updated total was open. Review your basket before continuing.";
      setValidationError(message);
      toast.error("Checkout changed", { description: message });
      return;
    }

    // D31–D33: redemption withdrew from the customer app. Pin the persisted
    // value to 0 before any create call so a legacy localStorage choice can
    // never reach an order, a coupon reprice, or the gateway payload.
    useCheckoutStore.getState().setLoyaltyPointsToRedeem(0);

    // The note draft belongs to the account/outlet that placed the order; it is
    // cleared only after success, only while it is still the exact draft
    // (`notesDraftMark`) captured above.
    // Re-read both tender and mode: a restored cash choice or a mode switch
    // after render must not reach the cash creator for a delivery order.
    const liveFulfillment = useStoreSelection.getState().fulfillment ?? fulfillment;
    // A reconfirmed PRICE_CHANGED total is authoritative; the displayed bill is
    // stale. Use `??` so a valid accepted zero paise is not mistaken for absent.
    const liveCodAvailability = cashOnDeliveryAvailability(
      useCheckoutStore.getState().checkoutFees,
      cash?.acceptedTotalPaise ?? (totals ? Math.round(finalPayable * 100) : null),
      liveFulfillment,
    );
    const liveMethod = usePaymentStore.getState().method;
    // 2. Cash on Delivery / Pay at Counter Flow
    if (liveMethod === "cash" && !recoveringZeroDue && finalPayable > 0) {
      if (!liveCodAvailability.allowed) {
        // Retire under the account lock and wait for the result. If the declined
        // attempt cannot be proven safe to retire, KEEP the cash tender: a
        // switch here could replay an order that may already exist.
        if (cash) {
          const uid = useAuthStore.getState().user?.id ?? null;
          let safe = false;
          try {
            safe = uid
              ? await retirePriceChangedCashAttemptAtomic(
                  uid,
                  cash.attemptId,
                  cash.acceptedTotalPaise,
                )
              : false;
          } catch {
            // Storage/lock rejection: `safe` stays false, so the cleanup below
            // releases busy/in-flight and PAY stays usable.
          }
          if (!safe) {
            if (!ownsGuard(submittedScope)) return;
            cashRetirementBlocked.current = true;
            const message =
              "We couldn't safely update your payment method. Check your orders and try again.";
            setValidationError(message);
            toast.error("Could not place order", { description: message });
            releaseGuard(submittedScope);
            return;
          }
        }
        if (!ownsGuard(submittedScope)) return;
        setPaymentMethod("upi");
        const message = liveCodAvailability.reason ?? "Delivery is paid online only.";
        setValidationError(message);
        toast.error(message);
        releaseGuard(submittedScope);
        return;
      }
      try {
        // Only the cash creation endpoint can price this order and set the
        // server-owned cash channel required by the kitchen admission gate.
        const routeScope = captureCompletionScope();
        const created = await orderRepository.createCashOrder(cash);
        if (!ownsGuard(submittedScope)) return;

        if (!created.success) {
          const paise = cashPriceChangedPaise(created.error);
          const attemptId = created.error.details?.attemptId;
          if (paise !== null && typeof attemptId === "string") {
            setRepricePrompt({
              displayed: totals?.grandTotal ?? 0,
              authoritative: paise / 100,
              cash: {
                attemptId,
                acceptedTotalPaise: paise,
                scope: cashSubmissionScope() ?? captureCompletionScope(),
              },
            });
            return;
          }
          const message = orderFailureMessage(created.error);
          setValidationError(message);
          toast.error("Could not place order", { description: message });
          return;
        }

        // Only the submitted account lifetime/basket/draft may be completed.
        // A changed cart/note or an ended session suppresses every success
        // effect and makes the confirmed receipt terminal: its id is shown,
        // PAY stays blocked, and no cleanup/navigation/reconciliation/tender
        // change is performed.
        // For a Continue replay the prompt-time scope is authoritative. The
        // repository recaptures live state when it takes the account lock; that
        // newer scope belongs to a different checkout and may NEVER authorise
        // cleanup of the request this replay actually sent.
        const submitted = cash ? cash.scope : (cashSubmissionScope() ?? routeScope);
        if (!submitted || !isCompletionScopeValid(submitted)) {
          const message = `Order ${created.data.id} was placed. Check your orders before paying again.`;
          setTerminalOrderId(created.data.id);
          setValidationError(message);
          toast.error("Order already placed", { description: message });
          return;
        }
        AudioService.playSuccess();
        void HapticService.notification("success");
        // D31–D33: no loyalty balance refresh — balances/ledger are server-owned.
        // A recovered receipt proves an EARLIER order, not the current draft:
        // the basket is still ours to clean, the note is not. A fresh
        // submission still clears the exact mark it captured before the POST.
        void cartRepository.clear();
        if (!confirmedRecovery) {
          useCheckoutStore.getState().clearNotesAfterCompletedOrder(notesDraftMark);
        }
        void navigate({
          to: "/orders/$orderId/track",
          params: { orderId: created.data.id },
          replace: true,
        });
      } catch (err) {
        // Raw exception text never reaches the red alert box (P1-8).
        console.error("[checkout] cash order exception:", err);
        const msg = "We couldn't place your order. Please try again.";
        setValidationError(msg);
        toast.error("Could not place order", { description: msg });
      } finally {
        releaseGuard(submittedScope);
      }
      return;
    }

    // 3. Online Razorpay Flow. A zero-due bill uses the existing server cash
    // creator: it validates the coupon and writes a real zero-due order. It
    // must NOT mint an unpaid online draft or claim payment success.
    // Defence in depth behind the handlePlaceOrder guard above: an unverified
    // bill (totals null => finalPayable 0) must never enter this branch.
    if (!billBlocked && (recoveringZeroDue || finalPayable <= 0)) {
      try {
        const zeroRouteScope = captureCompletionScope();
        const zeroDue = await orderRepository.createCashOrder({ zeroDueOnly: true });
        if (!ownsGuard(submittedScope)) return;
        if (!zeroDue.success) {
          const message =
            zeroDue.error.code === "PRICE_CHANGED"
              ? "This order is no longer free. Review your updated bill before placing it."
              : orderFailureMessage(zeroDue.error);
          setValidationError(message);
          toast.error("Could not place order", { description: message });
          return;
        }
        if (zeroDue.data.cashDuePaise !== 0) {
          setValidationError(
            "The final total changed. Please review your bill before placing the order.",
          );
          return;
        }
        const zeroScope = cashSubmissionScope() ?? zeroRouteScope;
        if (!zeroScope || !isCompletionScopeValid(zeroScope)) {
          const message = `Order ${zeroDue.data.id} was placed. Check your orders before paying again.`;
          setTerminalOrderId(zeroDue.data.id);
          setValidationError(message);
          toast.error("Order already placed", { description: message });
          return;
        }
        // A recovered older receipt never cleans a DIFFERENT (newer) cart:
        // the replayed attempt belongs to that older basket. But when the
        // pending attempt matched the live basket at observation AND this
        // submission's scope is still valid, the basket on screen IS the
        // ordered basket — leaving it payable would re-offer an order that
        // already exists (mirrors the cash path, which clears the same
        // basket and only spares the note draft for a confirmed recovery).
        const recoveringBasketUnchanged =
          recoveringZeroDue &&
          recoveringBasketMatches &&
          !!submittedScope &&
          isCompletionScopeValid(submittedScope);
        if (!recoveringZeroDue || recoveringBasketUnchanged) {
          if (!recoveringZeroDue) {
            toast.success("No payment due", {
              description: "Your discount covered the full bill.",
            });
            AudioService.playSuccess();
            void HapticService.notification("success");
          }
          void cartRepository.clear();
          if (!confirmedRecovery) {
            useCheckoutStore.getState().clearNotesAfterCompletedOrder(notesDraftMark);
          }
        }
        void navigate({
          to: "/orders/$orderId/track",
          params: { orderId: zeroDue.data.id },
          replace: true,
        });
      } catch (err) {
        console.error("[checkout] zero-due order exception:", err);
        const msg = "We couldn't place your order. Please try again.";
        setValidationError(msg);
        toast.error("Could not place order", { description: msg });
      } finally {
        releaseGuard(submittedScope);
      }
      return;
    }
    // R5-B2: the online path used to trust the render-time state after the
    // validateCart await. Recheck the submitted identity before any online
    // effect: a changed basket/draft/session cannot mint a gateway order.
    if (!ownsGuard(submittedScope)) return;
    if (!isCompletionScopeValid(submittedScope)) {
      releaseGuard(submittedScope);
      const message =
        "Your checkout changed while placing the order. Review your basket before trying again.";
      setValidationError(message);
      toast.error("Checkout changed", { description: message });
      return;
    }
    // Per-attempt release for the cross-tab gateway lock below: held until
    // this attempt's gateway callback (or a throw) settles. Every exit that
    // never opened the modal releases it too, or the retry would contend with
    // its own abandoned attempt.
    let releaseGatewayTabLock: (() => void) | null = null;
    const releaseGatewayLock = () => {
      const release = releaseGatewayTabLock;
      releaseGatewayTabLock = null;
      release?.();
    };
    try {
      setPaymentStatus("preparing");
      setPaymentFailure(null);
      const quoteForPayment = useCheckoutStore.getState().checkoutFees;
      // Quote expiry mid-submit: the tap-time check ran before the
      // validateCart await, so the quote may have died since. Never send an
      // expired deliveryQuoteId to the server — route through the same
      // re-quote recovery as a server refusal instead.
      if (
        isDelivery &&
        !deliveryQuoteView({
          state: quoteForPayment,
          fulfillment,
          hasAddress:
            Number.isFinite(selectedAddress?.lat) && Number.isFinite(selectedAddress?.lng),
          storeId: activeStore?.id ?? null,
        }).payEnabled
      ) {
        setPaymentStatus("idle");
        await recoverFromQuoteRefusal(submittedScope);
        return;
      }

      // Cross-tab fence, account (+ outlet) scoped and taken BEFORE any
      // gateway order is minted. It is deliberately NOT basket-scoped: the
      // cart store has no cross-tab sync, so a quantity edit in one tab
      // derives a different basket hash while both tabs are paying the same
      // account. Held for the modal's lifetime; the losing tab fails soft.
      // Environments without the Web Locks API fail open (see gatewayTabLock).
      const tabLock = await acquireGatewayTabLock(
        gatewayTabLockKey(submittedScope.uid, useStoreSelection.getState().activeStore?.id ?? null),
      );
      if (!ownsGuard(submittedScope)) {
        tabLock?.release();
        return;
      }
      if (!tabLock) {
        releaseGuard(submittedScope);
        setPaymentStatus("idle");
        const message =
          "A payment is already open in another tab. Finish it there before paying again.";
        setValidationError(message);
        toast.info("Finish payment in the other tab", { description: message });
        return;
      }
      releaseGatewayTabLock = tabLock.release;

      const orderRes = await paymentRepository.createPaymentOrder({
        loyaltyPointsToRedeem: 0,
        // R8/R6: the server binds the charge to this courier quote.
        deliveryQuoteId:
          isDelivery && quoteForPayment.status === "ready"
            ? (quoteForPayment.deliveryQuoteId ?? undefined)
            : undefined,
      });
      // R5-B2: rebind the reply to the live submission before publishing any
      // outcome. A stale refusal must not re-quote/re-enter; a stale success
      // must not publish a payment order or open a gateway for a newer basket.
      if (!ownsGuard(submittedScope)) {
        releaseGatewayLock();
        return;
      }
      if (!isCompletionScopeValid(submittedScope)) {
        releaseGatewayLock();
        releaseGuard(submittedScope);
        setPaymentStatus("idle");
        return;
      }
      if (!orderRes.success) {
        // A stale/missing quote is recoverable: re-quote, then show the updated
        // price through the existing dialog before retrying. No gateway has
        // opened, so nothing can have been charged.
        if (isDelivery && isDeliveryQuoteRefusal(orderRes.error.code)) {
          // Release the lock BEFORE recoverFromQuoteRefusal re-enters
          // handlePlaceOrder, which claims it again. The recovery still owns
          // the guard across its re-quote awaits and releases at its exits.
          releaseGatewayLock();
          setPaymentStatus("idle");
          setPaymentFailure(null);
          await recoverFromQuoteRefusal(submittedScope);
          return;
        }
        releaseGatewayLock();
        releaseGuard(submittedScope);
        setPaymentStatus("failed");
        const message = orderFailureMessage(orderRes.error);
        setPaymentFailure({
          code: orderRes.error.code,
          message,
          // A reconciliation block and a store that is not taking online
          // orders are not retryable: retrying starts a second payment for
          // money the server already has, or cannot ever succeed.
          retryable: !isNonRetryableOrderFailure(orderRes.error.code),
        });
        if (orderRes.error.code === "PAYMENT_RECONCILIATION_PENDING") {
          // "Do not pay again" must also DISABLE Pay. The old code only showed
          // the toast, so the button stayed armed on the same screen.
          usePaymentStore.getState().setReconciliation(true, "PAYMENT_SYNC_PENDING");
        }
        setValidationError(message);
        if (orderRes.error.code === STORE_NOT_LINKED) setOrderingUnavailable(true);
        toast.error("Couldn't initiate online payment", { description: message });
        return;
      }

      // Server total wins, but never silently: the sheet would otherwise open
      // on a different number than the one the customer just reviewed. No rate
      // is invented here and no fee is sent - we only surface the authoritative
      // total and require acceptance when it changed.
      const displayedTotal = finalPayable;
      const authoritativeTotal =
        typeof orderRes.data.amount === "number" ? orderRes.data.amount : undefined;
      if (
        needsRepriceAcceptance(displayedTotal, authoritativeTotal, acceptedServerAmount.current)
      ) {
        // Continue re-enters handlePlaceOrder, which must be able to claim the
        // lock again.
        releaseGatewayLock();
        releaseGuard(submittedScope);
        setRepricePrompt({
          // The gate only returns true when both are finite numbers.
          displayed: displayedTotal as number,
          authoritative: authoritativeTotal as number,
        });
        return;
      }

      setPaymentOrder(orderRes.data);
      setPaymentStatus("waiting");

      await razorpayAdapter.initialize({
        order: orderRes.data,
        internalOrderId: usePaymentStore.getState().internalOrderId ?? undefined,
        uid: submittedScope.uid ?? undefined,
      });
      // R5-B3: initialize() is itself an await. Recheck the bound submission
      // before the modal can open; a superseded checkout gets no gateway order.
      if (!ownsGuard(submittedScope)) {
        releaseGatewayLock();
        return;
      }
      if (!isCompletionScopeValid(submittedScope)) {
        releaseGatewayLock();
        releaseGuard(submittedScope);
        setPaymentStatus("idle");
        return;
      }

      await razorpayAdapter.openCheckout(
        {
          onSuccess: async (result: PaymentResult) => {
            clearOpenModalMarker();
            // Synchronous markers first: Razorpay fires `modal.ondismiss`
            // after the success handler too, and a duplicate success callback
            // must never verify/finalize twice.
            successSeenFor.current = submittedScope;
            releaseGatewayLock();
            if (verifyStartedFor.current === submittedScope) return;
            verifyStartedFor.current = submittedScope;
            // A callback arriving after this submission released its guard
            // (finalized, failed, or cancelled) owns nothing: ignore it
            // BEFORE persisting proof or verifying a second time.
            if (!ownsGuard(submittedScope)) return;
            // Cross-tab claim, held from persisting the pending proof through
            // verify+finalize: a second tab rechecking the SAME persisted proof
            // must never post verify concurrently. A losing tab shows the
            // in-progress state and adopts the winner's durable result through
            // the normal recheck instead of verifying again.
            const claimOutcome = await acquirePaymentVerifyClaim(
              submittedScope.uid,
              verifyClaimScopeId(result),
            );
            // Acquiring is an await: the submission may be superseded by now.
            if (!ownsGuard(submittedScope)) {
              if (claimOutcome.status === "acquired") claimOutcome.claim.release();
              return;
            }
            if (claimOutcome.status !== "acquired") {
              setPaymentStatus("waiting");
              const message =
                claimOutcome.status === "finalized"
                  ? `Payment already confirmed for order ${claimOutcome.orderId}. Open your orders to see it.`
                  : "Payment received. Another tab is confirming it; this screen updates when that finishes. Do not pay again.";
              setPaymentFailure({
                code: "PAYMENT_SYNC_PENDING",
                message,
                retryable: false,
                paymentId: result.paymentId,
              });
              toast.info("Confirming payment", { description: message });
              return;
            }
            const verifyClaim: PaymentVerifyClaim = claimOutcome.claim;
            // Basket paid for, hashed at gateway return so the durable
            // records below are scoped to it (mirrors payment.tsx).
            const paidCart =
              typeof useCartStore.getState === "function"
                ? useCartStore.getState()
                : { lines, promo };
            const paidBasketHash = computeBasketHash(paidCart.lines, paidCart.promo?.code ?? null);
            try {
              // Persist the attempt BEFORE verifying: a reload or crash between
              // the gateway returning and verification settling otherwise leaves
              // no proof, and the re-armed PAY button can charge a second time.
              // The mount/tap guard reads this record and blocks payment; the
              // success/uncaptured paths below clear it.
              try {
                // Persist under the SUBMITTING uid even if the session expired
                // while the modal was open: the identity fence below still
                // blocks verify-outcome publication, cart clear and navigation
                // for a foreign identity, but the durable proof must survive
                // so re-login as the payer can reconcile (mirrors payment.tsx).
                const preUid = submittedScope?.uid;
                if (preUid) {
                  // The gateway PROOF (payment id + signature) must survive a
                  // reload too: it is what lets the mount recheck re-run the
                  // server verification instead of only reading the order.
                  paymentRepository.persistPendingGatewayResult?.(preUid, result, paidBasketHash);
                  persistPaymentReconciliation(preUid, {
                    internalOrderId:
                      usePaymentStore.getState().internalOrderId ?? result.internalOrderId ?? null,
                    gatewayOrderId:
                      usePaymentStore.getState().gatewayOrderId ?? result.orderId ?? null,
                    reason: "PAYMENT_SYNC_PENDING",
                    basketHash: paidBasketHash,
                    paymentId: result.paymentId,
                  });
                }
              } catch {
                // Storage unavailable: verification still runs; the server is
                // the authority and its own reconciliation paths still apply.
              }
              const verify = await paymentRepository.verifyPayment(result);
              // R5-B3: money may have moved. Outcomes, finalization and
              // reconciliation are account-bound only: a same-account cart/note
              // edit still finalizes exactly once. A changed uid/epoch writes
              // and publishes nothing. The server's verification is untouched.
              if (!ownsGuard(submittedScope)) return;
              if (!isSameAccountIdentity(submittedScope)) {
                releaseGuard(submittedScope);
                return;
              }
              if (verify.success && verify.data.verified) {
                // proceed to order finalization below
              } else if (!verify.success && verify.error.code === "TRANSFER_IN_PROGRESS") {
                releaseGuard(submittedScope);
                const reconUid = submittedScope.uid;
                usePaymentStore
                  .getState()
                  .setReconciliation(
                    true,
                    "TRANSFER_IN_PROGRESS",
                    usePaymentStore.getState().internalOrderId ?? result.internalOrderId ?? null,
                    usePaymentStore.getState().gatewayOrderId ?? result.orderId ?? null,
                  );
                persistPaymentReconciliation(reconUid, {
                  internalOrderId:
                    usePaymentStore.getState().internalOrderId ?? result.internalOrderId ?? null,
                  gatewayOrderId:
                    usePaymentStore.getState().gatewayOrderId ?? result.orderId ?? null,
                  reason: "TRANSFER_IN_PROGRESS",
                  basketHash: paidBasketHash,
                  paymentId: result.paymentId,
                });
                setPaymentStatus("waiting");
                const transferCopy = describePaymentRecovery("TRANSFER_IN_PROGRESS");
                setPaymentFailure({
                  code: "TRANSFER_IN_PROGRESS",
                  message: transferCopy.body,
                  retryable: false,
                  paymentId: result.paymentId,
                });
                toast.info(transferCopy.title, {
                  description: `${transferCopy.body}${result.paymentId ? ` Payment ID ${result.paymentId}.` : ""}`,
                });
                return;
              } else if (!verify.success && verify.error.code === "ORDER_TERMINAL") {
                releaseGuard(submittedScope);
                const reconUid = submittedScope.uid;
                usePaymentStore
                  .getState()
                  .setReconciliation(
                    true,
                    "ORDER_TERMINAL",
                    usePaymentStore.getState().internalOrderId ?? result.internalOrderId ?? null,
                    usePaymentStore.getState().gatewayOrderId ?? result.orderId ?? null,
                  );
                persistPaymentReconciliation(reconUid, {
                  internalOrderId:
                    usePaymentStore.getState().internalOrderId ?? result.internalOrderId ?? null,
                  gatewayOrderId:
                    usePaymentStore.getState().gatewayOrderId ?? result.orderId ?? null,
                  reason: "ORDER_TERMINAL",
                  basketHash: paidBasketHash,
                  paymentId: result.paymentId,
                });
                setPaymentStatus("waiting");
                const terminalCopy = describePaymentRecovery("ORDER_TERMINAL");
                setPaymentFailure({
                  code: "ORDER_TERMINAL",
                  message: terminalCopy.body,
                  retryable: false,
                  paymentId: result.paymentId,
                });
                toast.info(terminalCopy.title, {
                  description: `${terminalCopy.body}${result.paymentId ? ` Payment ID ${result.paymentId}.` : ""}`,
                });
                // Captured money: do not markPaymentFailed, do not invite re-pay.
                return;
              } else {
                releaseGuard(submittedScope);
                const outcome = resolveVerifyOutcome({
                  verify,
                  internalOrderId:
                    usePaymentStore.getState().internalOrderId ?? result.internalOrderId ?? null,
                  gatewayOrderId:
                    usePaymentStore.getState().gatewayOrderId ?? result.orderId ?? null,
                  paymentId: result.paymentId,
                });
                if (outcome.kind === "uncaptured") {
                  // Only a server-proven non-capture may flip the order to
                  // failed — signature failures and unknown codes (503, bad
                  // sig, unverified 200) never reach here (A08 B1).
                  if (isSameAccountIdentity(submittedScope)) {
                    // Proven non-capture: the pre-verify proof is spent.
                    paymentRepository.clearPendingGatewayResult?.(submittedScope.uid);
                    clearPaymentReconciliation(submittedScope.uid);
                    usePaymentStore.getState().clearReconciliation();
                  }
                  setPaymentStatus("failed");
                  setPaymentFailure({
                    code: outcome.code,
                    message: outcome.message,
                    retryable: outcome.retryable,
                    paymentId: result.paymentId,
                  });
                  toast.error("Payment verification failed", { description: outcome.message });
                  void orderRepository
                    .markPaymentFailed(outcome.internalOrderId)
                    .catch(() => undefined);
                  return;
                }
                // "verified" was handled by the branch above; anything else is
                // a reconciliation outcome. Keep the fallthrough fail-closed.
                if (outcome.kind !== "reconciliation") return;
                // Unknown / possibly-captured outcome: persist reconciliation
                // (which disables the pay button) and surface the recovery
                // panel — never a failed state that invites a re-pay (A08 B9).
                const reconUid = submittedScope.uid;
                usePaymentStore
                  .getState()
                  .setReconciliation(
                    true,
                    outcome.reason,
                    outcome.internalOrderId,
                    outcome.gatewayOrderId,
                  );
                persistPaymentReconciliation(reconUid, {
                  internalOrderId: outcome.internalOrderId,
                  gatewayOrderId: outcome.gatewayOrderId,
                  reason: outcome.reason,
                  basketHash: paidBasketHash,
                  paymentId: outcome.paymentId ?? result.paymentId,
                });
                setPaymentStatus("waiting");
                const copy = describePaymentRecovery(outcome.reason);
                setPaymentFailure({
                  code: outcome.reason,
                  message: copy.body,
                  retryable: false,
                  paymentId: result.paymentId,
                });
                toast.info(copy.title, {
                  description: `${copy.body}${result.paymentId ? ` Payment ID ${result.paymentId}.` : ""}`,
                });
                return;
              }
              setPaymentVerification(verify.data);

              const created = await orderRepository.finalizePaidOrder({
                confirmedOrderId: verify.data.confirmedOrderId,
                transactionId: result.paymentId,
              });
              // Publish the finalized order to any waiting tab BEFORE the local
              // ownership checks below: the money is settled either way, and a
              // tab that lost the guard must not strand the other tab's claim.
              if (created.success) verifyClaim.release(created.data.id);

              // Capture ownership BEFORE release retires it (releaseGuard
              // clears activeSubmission), then apply the same checks.
              const ownedBeforeRelease = ownsGuard(submittedScope);
              releaseGuard(submittedScope);
              // R5-B3/R5-B4: a superseded attempt owns neither publication nor
              // the guard; account identity gates money-time writes and full
              // scope gates local cleanup/navigation/reconciliation clearing.
              if (!ownedBeforeRelease || !isSameAccountIdentity(submittedScope)) return;
              // Paid-but-no-order is NOT success: money moved, no order record.
              // Never clear the cart or navigate to tracking here — surface the
              // failure with the gateway payment id for support recovery.
              if (!created.success) {
                const reconUid = submittedScope.uid;
                usePaymentStore
                  .getState()
                  .setReconciliation(
                    true,
                    "PAYMENT_SYNC_PENDING",
                    verify.data.confirmedOrderId ?? null,
                    result.orderId ?? null,
                  );
                persistPaymentReconciliation(reconUid, {
                  internalOrderId: verify.data.confirmedOrderId ?? null,
                  gatewayOrderId: result.orderId ?? null,
                  reason: "PAYMENT_SYNC_PENDING",
                  basketHash: paidBasketHash,
                  paymentId: result.paymentId,
                });
                setPaymentStatus("waiting");
                setPaymentFailure({
                  code: "PAYMENT_SYNC_PENDING",
                  message: `Payment received (ID ${result.paymentId}); order sync pending. Do not pay again.`,
                  retryable: false,
                  paymentId: result.paymentId,
                });
                toast.info("Payment received — order sync pending", {
                  description: `Payment ID ${result.paymentId}. Our servers have your order. Do not pay again.`,
                });
                return;
              }
              if (!isCompletionScopeValid(submittedScope)) {
                // Same account, newer basket/note: the money is finalized, so
                // surface a visible non-retryable receipt with BOTH ids and
                // keep PAY blocked. Never clear the newer cart/notes nor
                // reconciliation, and never navigate to the superseded order.
                const message = `Order ${created.data.id} was placed; payment ${result.paymentId}. Check your orders before paying again.`;
                setTerminalOrderId(created.data.id);
                setPaymentStatus("waiting");
                setPaymentFailure({
                  code: "PAYMENT_SYNC_PENDING",
                  message,
                  retryable: false,
                  paymentId: result.paymentId,
                });
                setValidationError(message);
                toast.info("Payment received — order placed", { description: message });
                usePaymentStore
                  .getState()
                  .setReconciliation(
                    true,
                    "PAYMENT_SYNC_PENDING",
                    created.data.id,
                    result.orderId ?? null,
                  );
                persistPaymentReconciliation(submittedScope.uid, {
                  internalOrderId: created.data.id,
                  gatewayOrderId: result.orderId ?? null,
                  reason: "PAYMENT_SYNC_PENDING",
                  basketHash: paidBasketHash,
                  finalizedOrderId: created.data.id,
                  paymentId: result.paymentId,
                });
                return;
              }
              setPaymentStatus("success");
              AudioService.playSuccess();
              void HapticService.notification("success");
              // D31–D33: balances/ledger stay server-owned; nothing to refresh
              // here because the app no longer presents a wallet.
              const reconUid = submittedScope.uid;
              // Finalized: both the durable guard and the gateway proof are
              // spent. Leaving the proof behind would let a later mount
              // re-verify (and re-finalize) an already settled payment.
              paymentRepository.clearPendingGatewayResult?.(reconUid);
              clearPaymentReconciliation(reconUid);
              usePaymentStore.getState().clearReconciliation();
              void cartRepository.clear();
              useCheckoutStore.getState().clearNotesAfterCompletedOrder(notesDraftMark);
              const orderId = created.success ? created.data.id : verify.data.confirmedOrderId;
              void navigate({
                to: "/orders/$orderId/track",
                params: { orderId },
                replace: true,
              });
            } catch (err) {
              if (!ownsGuard(submittedScope)) return;
              releaseGuard(submittedScope);
              // R5-B3: guard BEFORE any reconciliation write or UI effect.
              // Money may have moved, so a same-account basket/note edit still
              // reconciles; a changed account/lifetime writes nothing.
              if (!isSameAccountIdentity(submittedScope)) {
                // Keep the uid-scoped pre-verify proof: money may already have
                // moved, so deleting it would re-arm PAY for a possibly
                // captured payment. It stays under the PAYER's uid (invisible
                // to this session) so re-login as the payer reconciles it —
                // mirrors payment.tsx, whose catch publishes nothing here.
                return;
              }
              // Post-gateway unknown exception (verify/finalize threw after
              // money may have moved): persist reconciliation and surface the
              // recovery panel — never a failed state that invites a re-pay,
              // never a cart clear or confirmation navigation (A08 B9).
              console.error("[checkout] post-payment exception:", err);
              const reconUid = submittedScope.uid;
              const store = usePaymentStore.getState();
              const boundInternal = store.internalOrderId ?? result.internalOrderId ?? null;
              const boundGateway = store.gatewayOrderId ?? result.orderId ?? null;
              store.setReconciliation(true, "PAYMENT_SYNC_PENDING", boundInternal, boundGateway);
              persistPaymentReconciliation(reconUid, {
                internalOrderId: boundInternal,
                gatewayOrderId: boundGateway,
                reason: "PAYMENT_SYNC_PENDING",
                basketHash: paidBasketHash,
                paymentId: result.paymentId,
              });
              setPaymentStatus("waiting");
              const copy = describePaymentRecovery("PAYMENT_SYNC_PENDING");
              setPaymentFailure({
                code: "PAYMENT_SYNC_PENDING",
                message: copy.body,
                retryable: false,
                paymentId: result.paymentId,
              });
              toast.info(copy.title, {
                description: `${copy.body}${result.paymentId ? ` Payment ID ${result.paymentId}.` : ""}`,
              });
            } finally {
              // Idempotent: a finalized success publishes its order id first;
              // every other exit (failure, reconciliation, throw) releases the
              // claim so a waiting tab can retry.
              verifyClaim.release();
            }
          },
          onFailure: (err) => {
            clearOpenModalMarker();
            releaseGatewayLock();
            // A late failure event after the success callback must not clobber
            // the in-flight verification (same rule as onCancel).
            if (successSeenFor.current === submittedScope) return;
            if (!ownsGuard(submittedScope)) return;
            releaseGuard(submittedScope);
            // Pre-money callback bound to THIS submission: a stale attempt may
            // only release its own spinner, never publish into newer state.
            if (!isCompletionScopeValid(submittedScope)) return;
            // P1-8: gateway description text is not customer copy and can carry
            // card fragments. Log only the bounded code.
            logger.warn("payments.gateway_failure", { code: err.code });
            const failureCode = typeof err.code === "string" && err.code.trim() ? err.code : null;
            if (!failureCode || !submittedScope?.uid) {
              // No attributable gateway code: keep the plain failure surface.
              setPaymentStatus("failed");
              toast.error("Payment not completed", {
                description: "Please try again or choose another payment method.",
              });
              return;
            }

            const failureUid = submittedScope.uid;
            const store = usePaymentStore.getState();
            const failureInternalId = store.internalOrderId ?? null;
            const failureGatewayId =
              store.gatewayOrderId ??
              orderRes.data.razorpayOrderId ??
              orderRes.data.orderId ??
              null;
            const failureCart =
              typeof useCartStore.getState === "function"
                ? useCartStore.getState()
                : { lines, promo };
            const failureBasketHash = computeBasketHash(
              failureCart.lines,
              failureCart.promo?.code ?? null,
            );
            // A durable marker belongs to THIS attempt only when its basket
            // (when recorded) and one of its ids match. Otherwise it may be a
            // foreign basket's do-not-pay marker, which is never touched.
            const recordMatchesAttempt = (
              candidate: {
                internalOrderId?: string | null;
                gatewayOrderId?: string | null;
                basketHash?: string | null;
              } | null,
            ) =>
              !!candidate &&
              (candidate.basketHash == null || candidate.basketHash === failureBasketHash) &&
              ((!!candidate.gatewayOrderId && candidate.gatewayOrderId === failureGatewayId) ||
                (!!candidate.internalOrderId && candidate.internalOrderId === failureInternalId));

            // Pre-modal script load failure: Razorpay never opened, so there
            // was no payment attempt. Do NOT write a new reconciliation
            // record (and NEVER clear an older session's durable record —
            // that older payment is still unresolved until proven uncaptured).
            if (isPreModalCheckoutError(failureCode)) {
              const durable = loadPaymentReconciliation(failureUid);
              if (durable && !durable.finalizedOrderId) {
                store.setReconciliation(
                  true,
                  durable.reason,
                  durable.internalOrderId,
                  durable.gatewayOrderId,
                  durable.basketHash,
                  durable.finalizedOrderId,
                );
                setPaymentStatus("waiting");
                const priorCopy = describePaymentRecovery("PAYMENT_SYNC_PENDING");
                setPaymentFailure({
                  code: "PAYMENT_SYNC_PENDING",
                  message: priorCopy.body,
                  retryable: false,
                });
                return;
              }
              const message =
                "Checkout could not load — check your connection and tap Pay to try again.";
              setPaymentStatus("failed");
              setPaymentFailure({
                code: failureCode,
                message,
                retryable: true,
              });
              setValidationError(message);
              toast.error("Checkout could not load", { description: message });
              return;
            }

            // A gateway failure event does NOT prove non-capture, but a
            // PROVEN decline does: a stale guard from an earlier uncertain
            // attempt on this same basket/ids may be released.
            if (isProvenGatewayDecline(failureCode)) {
              const durable = loadPaymentReconciliation(failureUid);
              if (durable && !durable.finalizedOrderId && recordMatchesAttempt(durable)) {
                clearPaymentReconciliation(failureUid);
              }
              const live = usePaymentStore.getState();
              if (
                live.reconciliationPending &&
                recordMatchesAttempt({
                  internalOrderId: live.internalOrderId,
                  gatewayOrderId: live.gatewayOrderId,
                  basketHash: live.reconciliationBasketHash,
                })
              ) {
                live.clearReconciliation();
              }
              setPaymentStatus("failed");
              toast.error("Payment not completed", {
                description: "Please try again or choose another payment method.",
              });
              return;
            }

            // Uncertain failure: reconcile so a retry cannot double-charge.
            // The callback carries no payment id, so the persisted gateway
            // return is the only source - and only when it belongs to THIS
            // attempt's gateway/internal order.
            const pendingReturn = paymentRepository.loadPendingGatewayResult?.(failureUid) ?? null;
            // The payment id belongs to a GATEWAY order: when this attempt has
            // one, the proof must be for that exact order. The internal id is
            // only a fallback when no gateway id is bound.
            const pendingMatchesAttempt =
              !!pendingReturn &&
              (failureGatewayId
                ? pendingReturn.orderId === failureGatewayId
                : !!failureInternalId && pendingReturn.internalOrderId === failureInternalId);
            const failurePaymentId = pendingMatchesAttempt ? pendingReturn!.paymentId : null;
            try {
              persistPaymentReconciliation(failureUid, {
                internalOrderId: failureInternalId,
                gatewayOrderId: failureGatewayId,
                reason: "PAYMENT_SYNC_PENDING",
                basketHash: failureBasketHash,
                paymentId: failurePaymentId,
              });
            } catch {
              // Storage unavailable: the in-memory guard below still blocks.
            }
            store.setReconciliation(
              true,
              "PAYMENT_SYNC_PENDING",
              failureInternalId,
              failureGatewayId,
              failureBasketHash,
            );
            setPaymentStatus("waiting");
            const copy = describePaymentRecovery("PAYMENT_SYNC_PENDING");
            setPaymentFailure({
              code: "PAYMENT_SYNC_PENDING",
              message: copy.body,
              retryable: false,
              paymentId: failurePaymentId ?? undefined,
            });
            toast.info(copy.title, {
              description: `${copy.body}${failurePaymentId ? ` Payment ID ${failurePaymentId}.` : ""}`,
            });
          },
          onCancel: () => {
            clearOpenModalMarker();
            releaseGatewayLock();
            // Razorpay fires `modal.ondismiss` after the success handler too:
            // a dismissal must never clobber an in-flight verification
            // (mirrors /payment's guard).
            if (successSeenFor.current === submittedScope) return;
            if (!ownsGuard(submittedScope)) return;
            // A modal dismissal proves nothing about capture: the success
            // callback (or its capture) may have been lost. Persist a durable
            // uid-scoped do-not-pay record SYNCHRONOUSLY, before releasing
            // the guard, so a reload / re-entry cannot start a second gateway
            // order for this basket while the outcome is unknown — mirrors
            // payment.tsx. Only a server-proven non-capture may clear it.
            if (submittedScope?.uid) {
              const dismissalUid = submittedScope.uid;
              const scopeStillValid = isCompletionScopeValid(submittedScope);
              const store = usePaymentStore.getState();
              const dismissalInternalId = store.internalOrderId ?? null;
              const dismissalGatewayId =
                store.gatewayOrderId ??
                orderRes.data.razorpayOrderId ??
                orderRes.data.orderId ??
                null;
              const dismissalCart =
                typeof useCartStore.getState === "function"
                  ? useCartStore.getState()
                  : { lines, promo };
              // Only bind the marker to the basket when the SUBMITTED scope is
              // still the live one. After a session expiry or a note/cart edit
              // the live cart is a different basket; recording its hash would
              // mislabel it, so store no hash (the recheck then keeps the
              // do-not-pay posture for any non-empty cart).
              const dismissalBasketHash = scopeStillValid
                ? computeBasketHash(dismissalCart.lines, dismissalCart.promo?.code ?? null)
                : null;
              try {
                persistPaymentReconciliation(dismissalUid, {
                  internalOrderId: dismissalInternalId,
                  gatewayOrderId: dismissalGatewayId,
                  reason: "PAYMENT_SYNC_PENDING",
                  basketHash: dismissalBasketHash,
                });
              } catch {
                // Storage unavailable: the in-memory guard below still blocks
                // PAY for this session; the server remains the authority.
              }
              // Recheck the SERVER under the SUBMITTING account (never the
              // dismissal) and release only on proof of non-capture - but only
              // while this screen IS the submission's. A superseded scope must
              // publish nothing into the newer screen; its durable record is
              // re-hydrated when the submitting account returns.
              if (scopeStillValid) {
                void recheckInterruptedPayment(dismissalUid);
                store.setReconciliation(
                  true,
                  "PAYMENT_SYNC_PENDING",
                  dismissalInternalId,
                  dismissalGatewayId,
                  dismissalBasketHash,
                );
                releaseGuard(submittedScope);
                setPaymentStatus("waiting");
                const copy = describePaymentRecovery("PAYMENT_SYNC_PENDING");
                setPaymentFailure({
                  code: "PAYMENT_SYNC_PENDING",
                  message: copy.body,
                  retryable: false,
                });
                toast.info(copy.title, {
                  description: `${copy.body} Do not pay again.`,
                });
                return;
              }
              // The screen now belongs to a newer identity/basket: publish no
              // status or copy into it, and release the abandoned guard.
              releaseGuard(submittedScope);
              return;
            }
            releaseGuard(submittedScope);
            if (!isCompletionScopeValid(submittedScope)) return;
            setPaymentStatus("cancelled");
            toast.info("Payment cancelled. You can retry when ready.");
          },
          onBridgeStalled: () => {
            // UPI app-switch / bridge hang: money MAY be moving even though no
            // callback arrived. Surface the do-not-pay recovery panel + run
            // the server recheck, WITHOUT releasing `activeSubmission` so a
            // late genuine `onSuccess` signature still passes `ownsGuard` and
            // verifies normally. Pay stays disabled via `reconciliationPending`.
            if (successSeenFor.current === submittedScope) return;
            if (!ownsGuard(submittedScope)) return;
            if (!submittedScope?.uid) return;
            releaseGatewayLock();
            const bridgeUid = submittedScope.uid;
            const bridgeStore = usePaymentStore.getState();
            const bridgeInternalId = bridgeStore.internalOrderId ?? null;
            const bridgeGatewayId =
              bridgeStore.gatewayOrderId ??
              orderRes.data.razorpayOrderId ??
              orderRes.data.orderId ??
              null;
            const bridgeCart =
              typeof useCartStore.getState === "function"
                ? useCartStore.getState()
                : { lines, promo };
            const bridgeBasketHash = isCompletionScopeValid(submittedScope)
              ? computeBasketHash(bridgeCart.lines, bridgeCart.promo?.code ?? null)
              : null;
            try {
              persistPaymentReconciliation(bridgeUid, {
                internalOrderId: bridgeInternalId,
                gatewayOrderId: bridgeGatewayId,
                reason: "PAYMENT_SYNC_PENDING",
                basketHash: bridgeBasketHash,
              });
            } catch {
              // Storage unavailable: in-memory guard below still blocks PAY.
            }
            bridgeStore.setReconciliation(
              true,
              "PAYMENT_SYNC_PENDING",
              bridgeInternalId,
              bridgeGatewayId,
              bridgeBasketHash,
            );
            // Release the visual busy spinner (`!busy` gates panel render) while
            // keeping `activeSubmission.current` alive for late verification.
            setBusy(false);
            setPaymentStatus("waiting");
            const bridgeCopy = describePaymentRecovery("PAYMENT_SYNC_PENDING");
            setPaymentFailure({
              code: "PAYMENT_SYNC_PENDING",
              message: bridgeCopy.body,
              retryable: false,
            });
            toast.info("Payment not confirmed yet", { description: bridgeCopy.body });
            void recheckInterruptedPayment(bridgeUid);
          },
        },
        paymentMethod,
      );
    } catch (payErr) {
      // This attempt's modal never settled into a callback: drop its lock.
      releaseGatewayLock();
      if (!ownsGuard(submittedScope)) return;
      releaseGuard(submittedScope);
      // Pre-money initiation failure: release busy/in-flight safely, but a
      // superseded submission publishes no status/copy into the newer state.
      if (!isCompletionScopeValid(submittedScope)) return;
      setPaymentStatus("failed");
      // P1-8: raw gateway/exception text never reaches the red alert box —
      // customers get an honest recovery path instead.
      console.error("[checkout] payment initiation failed:", payErr);
      setValidationError(
        "Payment couldn't be completed. Please try again — if your amount was debited, contact support before retrying.",
      );
    }
  }

  return (
    <AppShell
      title="Checkout"
      backTo="/cart"
      showTabs={false}
      showTopBar
      bottomSlot={
        <div className="fixed inset-x-0 bottom-0 z-40 border-t border-divider bg-surface/95 backdrop-blur-md p-4 pb-[calc(1rem+env(safe-area-inset-bottom,0px))] shadow-2xl">
          <div className="mx-auto flex max-w-[520px] flex-wrap items-center justify-between gap-3">
            <div>
              <p className="text-sm font-medium text-text-secondary">
                {/* The sticky bar must never imply a final amount while the bill
                    is still provisional: the two readings disagreed live
                    ("To Pay ₹109" beside "Total so far … excludes packaging"). */}
                {quoteView.packagingPending ? "Total so far" : "To Pay"}
              </p>
              {/* The sticky bar owns this screen's payable announcement; the
                  in-flow "To Pay" row below stays silent so AT hears one region. */}
              <PayableLiveTotal
                label={quoteView.packagingPending ? "Total so far" : "To Pay"}
                display={
                  totals && !billBlocked && quoteView.showTotal
                    ? formatINR(acceptedServerTotal ?? finalPayable)
                    : "—"
                }
                className="type-price whitespace-nowrap text-xl text-text-primary"
              />
              {quoteView.packagingPending && !billBlocked && (
                <p className="type-caption text-text-secondary">Excludes packaging</p>
              )}
              {!pricesVerified && !repriceFailed && (
                <p className="type-caption text-text-secondary">Re-checking live menu prices…</p>
              )}
            </div>
            <button
              type="button"
              onClick={() => {
                if (placeOrderBlocked) return;
                void handlePlaceOrder();
              }}
              aria-disabled={placeOrderBlocked || undefined}
              aria-describedby={placeOrderBlockReason ? "checkout-pay-block-reason" : undefined}
              title={placeOrderBlockReason}
              className="flex min-h-12 min-w-0 flex-1 items-center justify-center gap-2 rounded-full bg-primary px-4 py-3 type-button text-primary-foreground shadow-sm transition-colors hover:bg-primary-hover active:scale-[0.98] disabled:opacity-50 cursor-pointer aria-disabled:opacity-50"
            >
              {/* A lock is an online-payment signifier; counter cash opens no
                  gateway, so it must not borrow it. */}
              {paymentMethod !== "cash" && <Lock className="h-4 w-4 stroke-[2.5px]" />}
              <span>
                {!fulfillmentSupported
                  ? "Choose fulfillment"
                  : onlineOrderingUnavailable
                    ? "Online ordering unavailable"
                    : !isAuthenticated
                      ? "Sign in to continue"
                      : !quoteView.payEnabled
                        ? quoteView.storeNotLinked
                          ? "Online ordering unavailable"
                          : quoteView.status === "idle" || quoteView.status === "loading"
                            ? isDelivery
                              ? "Pay — getting delivery price"
                              : "Pay — getting order price"
                            : isDelivery
                              ? "Pay — delivery unavailable"
                              : "Pay — price unavailable"
                        : reconciliationPending
                          ? "Payment under review"
                          : busy
                            ? "Processing Order..."
                            : !kitchen.isOpen
                              ? "Kitchen closed"
                              : !isOnline
                                ? "Offline — reconnect to pay"
                                : repriceFailed
                                  ? "Pay — prices unverified"
                                  : totalsFailed
                                    ? "Pay — bill unavailable"
                                    : totals === null
                                      ? "Pay — checking bill"
                                      : paymentMethod === "cash"
                                        ? `Place order — pay ${formatINR(finalPayable)} at the counter`
                                        : `Pay ${formatINR(finalPayable)} securely`}
              </span>
            </button>
            {placeOrderBlockReason ? (
              <span id="checkout-pay-block-reason" className="sr-only">
                {placeOrderBlockReason}
              </span>
            ) : null}
          </div>
        </div>
      }
    >
      <div className="mx-auto max-w-[520px] space-y-6 px-4 py-5 pb-36">
        {/* Kitchen closed: browsing stays open, ordering is gated below. */}
        <KitchenClosedBanner />

        {/* Price Recheck Banner */}
        {remainingLockSeconds !== null && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-large)] border border-warning/30 bg-warning/10 px-4 py-3 text-warning-text">
            <div className="flex min-w-0 flex-1 items-start gap-2 type-caption">
              <Timer className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
              <span>Prices rechecked — we'll confirm any change before you pay</span>
            </div>
            <span className="type-price shrink-0 text-sm">
              {formatCountdown(remainingLockSeconds)}
            </span>
          </div>
        )}

        {validationError && (
          <div
            role="alert"
            aria-live="assertive"
            className="rounded-[var(--radius-large)] border border-error/30 bg-error/10 p-4 type-body-medium text-error"
          >
            {validationError}
          </div>
        )}

        {/* Post-gateway recovery (A08 B9): exact payment id, do-not-pay-again,
            support + existing-order actions while the pay button is blocked. */}
        {recoveryReason && !busy && (
          <PaymentRecoveryPanel
            reason={recoveryReason}
            paymentId={paymentFailure?.paymentId ?? null}
            orderId={paymentGatewayOrderId}
            onCheckPaymentStatus={
              user?.id ? () => void recheckInterruptedPayment(user.id, { manual: true }) : undefined
            }
            checkingPaymentStatus={recheckingPayment}
            onContactSupport={() =>
              void navigate({
                to: "/support",
                search: {
                  topic: "payment",
                  paymentId: paymentFailure?.paymentId ?? undefined,
                  message: paymentFailure?.message ?? undefined,
                },
              })
            }
            onCheckOrders={() => void navigate({ to: "/orders" })}
          />
        )}

        {/* Bill unavailable: totals computation failed (e.g. no store pricing).
            PAY stays disabled until recompute succeeds — never charge ₹0. */}
        {totalsFailed && (
          <div
            role="alert"
            aria-live="assertive"
            className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-large)] border border-error/30 bg-error/10 p-4 type-body-medium text-error"
          >
            <span>Couldn&apos;t compute your bill. Check your connection and retry.</span>
            <button
              type="button"
              onClick={() => void recompute()}
              className="inline-flex min-h-11 shrink-0 cursor-pointer items-center rounded-full bg-error/15 px-4 type-button-sm transition-colors hover:bg-error/25"
            >
              Retry
            </button>
          </div>
        )}

        {/* Audit 2026-12-01 §3: the cart's stored prices are estimates until the
            live menu confirms them. A failed re-check pauses payment rather
            than charging a figure nobody verified. */}
        {repriceFailed && (
          <div
            role="alert"
            aria-live="assertive"
            className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-large)] border border-error/30 bg-error/10 p-4 type-body-medium text-error"
          >
            <span>
              Couldn&apos;t re-check today&apos;s prices. Checkout is paused so you never pay an
              outdated total.
            </span>
            <button
              type="button"
              onClick={() => setRepriceAttempt((attempt) => attempt + 1)}
              className="inline-flex min-h-11 shrink-0 cursor-pointer items-center rounded-full bg-error/15 px-4 type-button-sm transition-colors hover:bg-error/25"
            >
              Retry
            </button>
          </div>
        )}

        {/* R8: delivery/order price state. PAY is disabled while the server is
            still quoting, when the address is unserviceable, or on an outage —
            with an honest retry and, for delivery, takeaway as the escape.

            CLS: this banner used to MOUNT when a quote was pending and UNMOUNT
            when it became ready. Measured on the deployed bundle it mounted at
            +141px (t~700) and unmounted at -141px (t~1956), the largest single
            contributor to a 0.309/0.439/0.439 session-window CLS. The slot is
            therefore always present (for delivery) and only its CONTENTS swap;
            `min-h` reserves one message line plus the action row so none of the
            four states can change the page height. */}
        {(isDelivery || (quoteView.message && !quoteView.payEnabled)) && (
          <div
            data-quote-status-slot
            role="status"
            aria-live="polite"
            className={cn(
              // 8.75rem ≈ the measured 141px: one wrapped message line plus the
              // action row (p-4 + body line + 44px control + gap). Anything
              // smaller would still let the ready state collapse the space the
              // loading state needed.
              "min-h-[8.75rem] rounded-[var(--radius-large)]",
              quoteView.message &&
                !quoteView.payEnabled &&
                "border border-warning/30 bg-warning/10",
            )}
          >
            {quoteView.message && !quoteView.payEnabled && (
              <div className="flex flex-col items-start gap-3 p-4 type-body-medium text-warning-text">
                <span>{quoteView.message}</span>
                <span className="flex items-center gap-2">
                  {quoteView.canRetry && (
                    <button
                      type="button"
                      onClick={() => void refreshQuote()}
                      className="inline-flex min-h-11 shrink-0 cursor-pointer items-center rounded-full bg-warning/20 px-4 type-button-sm transition-colors hover:bg-warning/30"
                    >
                      Retry
                    </button>
                  )}
                  {quoteView.takeawaySelectable && (
                    <button
                      type="button"
                      onClick={() => setFulfillment("takeaway")}
                      className="inline-flex min-h-11 shrink-0 cursor-pointer items-center rounded-full bg-warning/20 px-4 type-button-sm transition-colors hover:bg-warning/30"
                    >
                      Switch to Takeaway
                    </button>
                  )}
                </span>
              </div>
            )}
          </div>
        )}

        {/* 1. Fulfillment Mode Details */}
        {!fulfillmentSupported ? (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-large)] border border-warning/40 bg-warning/10 p-4 type-body-medium text-warning-text"
          >
            <span>{fulfillmentBlockMessage}</span>
            <Link
              to="/stores"
              className="inline-flex min-h-11 shrink-0 items-center rounded-full bg-warning/20 px-4 type-button-sm transition-colors hover:bg-warning/30"
            >
              Choose Outlet
            </Link>
          </div>
        ) : (
          <FulfillmentDetailsCard
            fulfillment={fulfillment}
            store={activeStore}
            selectedAddress={selectedAddress}
            // CLS: the card must not paint "No delivery address selected"
            // before the read has answered. It was rendering that row at t~700
            // and removing it at t~1113 (-41px) inside the poor-CLS window. A
            // failed read is not an empty list either (CUS-18) — the address
            // block below owns that error copy and its retry.
            addressPending={isDelivery && !addressSettled}
            tableNumber={tableNumber}
            onTableNumberChange={(t) => setTableNumber(t)}
          />
        )}

        {/* Address Selection with Geofencing (Delivery Mode Only) — Standard Delivery only */}
        {isDelivery && (
          <div className="space-y-4 rounded-[var(--radius-large)] border border-divider bg-surface p-4 sm:p-5">
            {/* CUS-18: the read's own states. An in-flight or failed read is
                never rendered as "no saved addresses". */}
            {addressLoadState === "loading" && addresses.length === 0 ? (
              // CLS fix: the skeleton must occupy the same height the loaded
              // list will, or resolving it pushes the whole page down. Measured
              // live at 0.18 CLS. Two skeleton rows + the header matches the
              // common two-address case; the container min-height covers a
              // single-address account so neither direction shifts.
              <div role="status" aria-live="polite" className="space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  <h4 className="type-title-medium text-text-primary">Delivery Address</h4>
                  <span className="type-caption text-text-secondary">{ADDRESS_LOADING_COPY}</span>
                </div>
                <div className="min-h-[11.5rem] space-y-2.5">
                  <Skeleton className="h-20 w-full rounded-[var(--radius-large)]" />
                  <Skeleton className="h-20 w-full rounded-[var(--radius-large)]" />
                </div>
              </div>
            ) : addressLoadState === "error" && addresses.length === 0 ? (
              <div
                role="alert"
                className="space-y-3 rounded-[var(--radius-large)] border border-warning/40 bg-warning/10 p-4"
              >
                <p className="type-body-medium font-semibold text-warning-text">
                  {addressLoad.error ?? ADDRESS_LOAD_FAILED_COPY}
                </p>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => setAddressReload((value) => value + 1)}
                    className="inline-flex min-h-11 items-center rounded-full bg-warning/20 px-4 type-button-sm text-warning-text transition-colors hover:bg-warning/30"
                  >
                    Try again
                  </button>
                  <Link
                    to="/addresses/create"
                    search={{ returnTo: "/checkout" }}
                    className="inline-flex min-h-11 items-center rounded-full border border-divider bg-surface px-4 type-button-sm text-text transition-colors hover:bg-bg-secondary"
                  >
                    Add Delivery Address
                  </Link>
                </div>
              </div>
            ) : (
              <>
                {/* A failed read with a stale cached list: the selector stays,
                    but the failure is shown (with reload) instead of being
                    silently swallowed behind it — PAY is blocked above. */}
                {addressLoadState === "error" && (
                  <div
                    role="alert"
                    className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-large)] border border-warning/40 bg-warning/10 p-4"
                  >
                    <p className="type-body-medium font-semibold text-warning-text">
                      {addressLoad.error ?? ADDRESS_LOAD_FAILED_COPY}
                    </p>
                    <button
                      type="button"
                      onClick={() => setAddressReload((value) => value + 1)}
                      className="inline-flex min-h-11 shrink-0 cursor-pointer items-center rounded-full bg-warning/20 px-4 type-button-sm text-warning-text transition-colors hover:bg-warning/30"
                    >
                      Try again
                    </button>
                  </div>
                )}
                <AddressSelector
                  addresses={addresses}
                  selectedAddress={selectedAddress}
                  activeStore={activeStore}
                  onSelectAddress={(addr) => selectAddress(addr.id)}
                  onSwitchToTakeaway={() => setFulfillment("takeaway")}
                />
              </>
            )}
            <div className="pt-2 border-t border-divider">
              <div className="flex flex-wrap items-start gap-2.5 rounded-[var(--radius-medium)] border border-primary/30 bg-primary/5 p-3">
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[var(--radius-medium)] bg-primary text-primary-foreground">
                  <Bike className="h-4 w-4" />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="type-body font-semibold text-text-primary">Standard Delivery</p>
                  <p className="type-caption text-text-secondary">
                    {activeStore?.etaMinutes != null
                      ? `Delivery ETA ~${activeStore.etaMinutes} mins • No scheduling needed`
                      : "Delivery time is confirmed at checkout • No scheduling needed"}
                  </p>
                </div>
                <span className="shrink-0 rounded-full bg-primary/10 px-2.5 py-1 type-caption font-semibold text-primary-text">
                  ASAP
                </span>
              </div>
            </div>
          </div>
        )}

        {/* 2. Order Review & Cooking Notes */}
        <section className="space-y-4 rounded-[var(--radius-large)] border border-divider bg-surface p-4 sm:p-5">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-divider pb-3">
            <div className="flex min-w-0 items-center gap-2">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--radius-medium)] bg-primary/10 text-primary-text">
                <ShoppingBag className="h-4 w-4" />
              </div>
              <h2 className="type-title-medium text-text-primary">
                2. Order Review ({itemCount} {itemCount === 1 ? "Item" : "Items"})
              </h2>
            </div>
            <Link
              to="/cart"
              className="-mr-2 inline-flex min-h-11 items-center px-2 type-caption font-semibold text-primary-text hover:underline"
            >
              Edit Cart
            </Link>
          </div>

          <div className="space-y-2 divide-y divide-divider/50">
            {lines.map((line) => (
              <div
                key={line.lineId}
                className="flex items-start justify-between gap-3 pt-3 first:pt-0 select-none"
              >
                <div className="flex min-w-0 flex-1 items-start gap-2">
                  <span className="mt-1 flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[2px] border border-success p-[1px]">
                    <span className="h-1.5 w-1.5 rounded-full bg-success" />
                  </span>
                  <p className="type-body break-words font-medium text-text-primary">
                    <span className="mr-1 font-semibold text-primary-text">{line.quantity}x</span>{" "}
                    {line.name}
                  </p>
                </div>
                <span className="type-price shrink-0 whitespace-nowrap text-right text-text-primary">
                  {formatINR(line.unitPrice * line.quantity)}
                </span>
              </div>
            ))}
          </div>

          <div className="space-y-2 border-t border-divider pt-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm font-medium text-text">Cooking instructions</p>
              <Link
                to="/cart"
                className="inline-flex min-h-11 items-center text-sm font-semibold text-primary-text hover:underline"
              >
                Edit in Cart
              </Link>
            </div>
            {legacyDraftPending ? (
              <div
                role="alert"
                className="space-y-1 rounded-xl border border-warning/40 bg-warning/10 p-3"
              >
                <p className="text-sm font-medium text-text">
                  Your saved note needs review before payment
                </p>
                <p className="text-sm text-text-secondary">
                  It was saved by an older version and is longer than the 240-character limit. It is
                  not attached to this order. Review it in the cart.
                </p>
                <p className="max-h-24 overflow-y-auto whitespace-pre-wrap break-words text-sm text-text">
                  {legacyOrderNotes}
                </p>
              </div>
            ) : lineNotesPending ? (
              <div
                role="alert"
                className="space-y-1 rounded-xl border border-warning/40 bg-warning/10 p-3"
              >
                <p className="text-sm font-medium text-text">
                  Item notes need review before payment
                </p>
                <p className="text-sm text-text-secondary">
                  Some items still carry a note from an older cart. Move it into the order note or
                  remove it in the cart — it is not attached to this order.
                </p>
              </div>
            ) : orderNotes.trim().length > 0 ? (
              <p className="whitespace-pre-wrap break-words rounded-xl border border-divider bg-bg-secondary p-3 text-sm text-text">
                {orderNotes}
              </p>
            ) : (
              <p className="text-sm text-text-secondary">No cooking instructions added.</p>
            )}
          </div>
        </section>

        {/* 3. Coupons */}
        <section className="space-y-4 rounded-[var(--radius-large)] border border-divider bg-surface p-4 sm:p-5">
          <div className="flex items-center gap-2 border-b border-divider pb-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--radius-medium)] bg-accent/10 text-accent-text">
              <Sparkles className="h-4 w-4" />
            </div>
            <h2 className="type-title-medium text-text-primary">3. Coupons</h2>
          </div>

          <PromoInput applied={promo} onChanged={() => void recompute()} />

          {/* D31–D33: loyalty balance/redemption UI removed. Server-held
              balances and ledger history are preserved; the client always
              sends zero points. */}
        </section>

        {/* 4. Bill Summary */}
        <section className="space-y-4 rounded-[var(--radius-large)] border border-divider bg-surface p-4 sm:p-5">
          <div className="flex items-center gap-2 border-b border-divider pb-3">
            <h2 className="type-title-medium text-text-primary">4. Bill Breakdown</h2>
          </div>

          <div className="space-y-2.5 type-caption">
            <div className="flex items-start justify-between gap-3 text-text-secondary">
              <span>Item Total</span>
              <span className="type-price shrink-0 whitespace-nowrap text-right text-text-primary">
                {totals ? (
                  formatINR(totals.subtotal)
                ) : (
                  <span className="text-warning-text">unavailable</span>
                )}
              </span>
            </div>
            <div className="flex items-start justify-between gap-3 text-text-secondary">
              <span>{GST_RATE_LABEL}</span>
              <span className="type-price shrink-0 whitespace-nowrap text-right text-text-primary">
                {totals ? (
                  formatINR(totals.taxes)
                ) : (
                  <span className="text-warning-text">unavailable</span>
                )}
              </span>
            </div>
            <div className="flex min-h-[1.75rem] items-start justify-between gap-3 text-text-secondary">
              <span>Restaurant Packaging</span>
              <span className="type-price shrink-0 whitespace-nowrap text-right text-text-primary">
                {!isAuthenticated ? (
                  <span className="type-caption font-medium">Shown after you sign in</span>
                ) : !totals ? (
                  <span className="text-warning-text">unavailable</span>
                ) : quoteView.packagingFee !== null ? (
                  isDineIn && quoteView.packagingFee === 0 ? (
                    <span className="font-semibold text-success">FREE</span>
                  ) : (
                    formatINR(quoteView.packagingFee)
                  )
                ) : quoteView.status === "unserviceable" || quoteView.status === "error" ? (
                  // A terminal answer, never an eternal spinner: quoting failed,
                  // so the customer is told so and offered a retry.
                  <span className="text-warning-text">Unavailable</span>
                ) : (
                  <span className="text-warning-text">Getting price…</span>
                )}
              </span>
            </div>
            {/* Delivery Fee — server courier quote only (R8). No static fare. */}
            {isDelivery && (
              <div className="flex min-h-[1.75rem] items-start justify-between gap-3 text-text-secondary">
                <span>Delivery Fee</span>
                <span className="type-price shrink-0 whitespace-nowrap text-right text-text-primary">
                  {!isAuthenticated ? (
                    <span className="type-caption font-medium">Shown after you sign in</span>
                  ) : !totals ? (
                    <span className="text-warning-text">unavailable</span>
                  ) : quoteView.status === "unserviceable" || quoteView.status === "error" ? (
                    <span className="text-warning-text">Unavailable</span>
                  ) : quoteView.status !== "ready" ? (
                    <span className="text-warning-text">Getting price…</span>
                  ) : (
                    formatINR(totals.deliveryFee)
                  )}
                </span>
              </div>
            )}

            {/* Delivery Partner Tip — REMOVED (owner decision 2026-11-25 #1):
                hidden at launch, and it is part of no total. */}

            {totals?.promoDiscount ? (
              <div className="flex items-start justify-between gap-3 font-medium text-success">
                <span>Coupon Discount ({promo?.code ?? "PROMO"})</span>
                <span className="type-price shrink-0 whitespace-nowrap text-right">
                  -{formatINR(totals.promoDiscount)}
                </span>
              </div>
            ) : null}

            {/* Accepted reprice (CUS-11): the customer accepted the SERVER's
                total, so the local rows are reconciled to it here instead of
                leaving a superseded sum above an authoritative To Pay. */}
            {acceptedDelta !== 0 && (
              <div className="flex items-start justify-between gap-3 text-text-secondary">
                <span>Price update</span>
                <span className="type-price shrink-0 whitespace-nowrap text-right">
                  {acceptedDelta < 0 ? "-" : ""}
                  {formatINR(Math.abs(acceptedDelta))}
                </span>
              </div>
            )}

            <div className="flex items-start justify-between gap-3 border-t border-divider pt-3 type-title-medium text-text-primary">
              <span>{quoteView.packagingPending ? "Total so far" : "To Pay"}</span>
              <span className="type-price shrink-0 whitespace-nowrap text-right text-lg text-text-primary">
                {!billBlocked && quoteView.showTotal ? formatINR(finalPayable) : "—"}
              </span>
            </div>
            {/* CLS fix: the caveat used to be INSERTED when the quote resolved,
                which pushed everything below it down. It now always occupies
                one reserved line and simply renders empty when not needed, so
                the block height is identical loading and loaded. */}
            <p
              aria-hidden={!quoteView.packagingPending}
              className="min-h-[1.25rem] text-right type-caption text-text-secondary"
            >
              {quoteView.packagingPending
                ? "Excludes packaging, which this outlet prices at checkout."
                : "\u00A0"}
            </p>
          </div>
        </section>

        {/* 5. Payment Method Selector */}
        <section className="rounded-[var(--radius-large)] border border-divider bg-surface p-4 sm:p-5">
          <PaymentMethodSelector
            selectedMethod={paymentMethod}
            onSelectMethod={(method) => {
              cashRetirementBlocked.current = false;
              setPaymentMethod(method);
            }}
            isDelivery={isDelivery}
            isTakeaway={isTakeaway}
            cashDisabledReason={codAvailability.reason}
          />
        </section>

        {/* 6. WhatsApp order updates — OPT-IN, OFF by default (2026-11-25 #3). */}
        <WhatsappOptInCheckbox checked={whatsappOptIn} onChange={setWhatsappOptIn} />
      </div>

      {/* In-Place Frictionless Phone+OTP Authentication Sheet */}
      <QuickAuthSheet
        isOpen={authSheetOpen}
        onClose={() => {
          setAuthSheetOpen(false);
          if (!postAuthSucceededRef.current) {
            clearPendingPostAuthSubmit();
          }
          postAuthSucceededRef.current = false;
        }}
        onSuccess={() => {
          postAuthSucceededRef.current = true;
          setAuthSheetOpen(false);
          pendingPostAuthRef.current = true;
          pendingPostAuthBasketRef.current = postAuthCartSignatureRef.current;
          setPendingPostAuthSubmit(true);
        }}
      />
      <ConfirmDialog
        open={repricePrompt !== null}
        onOpenChange={(open) => {
          if (!open) setRepricePrompt(null);
        }}
        title="Your total has been updated"
        description={
          repricePrompt
            ? `The final total is ${formatINR(repricePrompt.authoritative)} (you were shown ${formatINR(repricePrompt.displayed)}). Continue with the updated amount?`
            : undefined
        }
        confirmLabel="Continue"
        cancelLabel="Cancel"
        onConfirm={() => {
          if (!repricePrompt) return;
          if (repricePrompt.cash) {
            const { scope, ...cash } = repricePrompt.cash;
            setRepricePrompt(null);
            // Continue belongs to the submission that earned this prompt. A
            // cart/note edit or a session advance while it was open must not
            // replay onto newer state.
            if (!scope || !isCompletionScopeValid(scope)) {
              const message =
                "Your checkout changed while the updated total was open. Review your basket before continuing.";
              setValidationError(message);
              toast.error("Checkout changed", { description: message });
              return;
            }
            void handlePlaceOrderRef.current({ ...cash, scope });
            return;
          }
          acceptedServerAmount.current = repricePrompt.authoritative;
          setAcceptedServerTotal(repricePrompt.authoritative);
          setRepricePrompt(null);
          void handlePlaceOrderRef.current();
        }}
      />
    </AppShell>
  );
}
