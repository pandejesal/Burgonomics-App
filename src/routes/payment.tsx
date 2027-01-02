import * as React from "react";
import { createFileRoute, useNavigate, Link } from "@tanstack/react-router";
import {
  MapPin,
  Clock,
  ShieldAlert,
  RotateCcw,
  RefreshCw,
  ArrowLeft,
  Lock,
  FileText,
  Tag,
  Store,
  Notebook,
  Coins,
  CreditCard,
  Banknote,
  CheckCircle2,
  XCircle,
  AlertCircle,
  RefreshCcw,
  Loader2,
  ChevronRight,
} from "lucide-react";
import { motion, AnimatePresence } from "motion/react";

import { AppShell } from "@/shared/layouts/AppShell";
import { AppButton } from "@/shared/components/common/AppButton";
import { AppBadge } from "@/shared/components/common/AppBadge";
import { Text } from "@/shared/components/common/Text";
import { EmptyState } from "@/shared/components/feedback/EmptyState";
import { FailureState } from "@/shared/components/feedback/FailureState";
import { AudioService } from "@/core/services/audio";
import { Skeleton } from "@/shared/components/feedback/Skeleton";
import { Spinner } from "@/shared/components/feedback/Spinner";
import { useHydrated } from "@/shared/hooks/useHydrated";
import { useCartPersistHydrated } from "@/features/cart/hooks/useCartPersistHydrated";
import { formatINR, round2 } from "@/core/utils/format";
import { PayableLiveTotal } from "@/shared/components/common/PayableLiveTotal";
import { logger } from "@/core/logging/logger";
import { toUserMessage } from "@/core/errors/userMessages";
import { ConfirmDialog } from "@/shared/components/common/ConfirmDialog";
import { needsRepriceAcceptance } from "@/features/checkout/utils/repriceAcceptance";
import {
  cashPriceChangedPaise,
  isZeroCashDue,
} from "@/features/payments/services/cashCheckoutDecision";
import { toast } from "@/shared/components/feedback/AppToaster";
import { HapticService } from "@/core/services/haptics";
import { useAppConfig } from "@/core/state/appConfigStore";
import { appConfig } from "@/core/config/env";

import { useCartStore, selectItemCount, cartRepository } from "@/features/cart";
import {
  ReviewItemsList,
  useCheckoutStore,
  useCheckoutFees,
  deliveryQuoteView,
  isDeliveryQuoteRefusal,
} from "@/features/checkout";
import type { CartTotals } from "@/features/cart/models";
import {
  cashOnDeliveryAvailability,
  isCheckoutFeesUsable,
} from "@/features/checkout/state/checkoutFeesTypes";
import {
  classifyCashLifecycle,
  clearPendingCashOrder,
  retirePriceChangedCashAttemptAtomic,
} from "@/features/payments/services/pendingCashOrder";
import { useStoreSelection, storeSupportsFulfillment } from "@/features/stores/state/storeStore";
import * as authStoreModule from "@/features/auth/state/authStore";
import { useAuthStore, selectIsAuthenticated } from "@/features/auth/state/authStore";
import { useAddressStore, selectSelectedAddress } from "@/features/addresses";
import {
  paymentRepository,
  usePaymentStore,
  razorpayAdapter,
  PaymentMethodList,
  SecurePaymentBadge,
  RazorpayModalHandler,
} from "@/features/payments";
import type { PaymentResult } from "@/features/payments/models";
import type { PaymentOrder, PaymentPreflight } from "@/features/payments/models";
import type { ApiResult } from "@/core/network/http";
import { ok } from "@/core/network/http";
import {
  COURIER_COD_DISABLED,
  describePaymentFailure,
  isNonRetryableOrderFailure,
} from "@/features/payments/utils/paymentFailure";
import { payCtaPolicy } from "@/features/payments/utils/payCtaPolicy";
import { GST_INCLUDED_LABEL, GST_RATE_LABEL } from "@/shared/pricing/gstDisclosure";
import {
  acquireGatewayTabLock,
  gatewayTabLockKey,
  hasGatewayTabLockSupport,
} from "@/features/payments/utils/gatewayTabLock";
import {
  clearOpenModalMarker,
  describePaymentRecovery,
  isPreModalCheckoutError,
  isProvenGatewayDecline,
  isRecoveryReason,
  isServerPaidRecoveryOrder,
  resolveVerifyOutcome,
  type RecoveryReason,
} from "@/features/payments/utils/paymentRecovery";
import { bootstrapInterruptedPayment } from "@/features/payments/utils/bootstrapInterruptedPayment";
import { recheckDraftPayment } from "@/features/payments/utils/recheckDraftPayment";
import { PaymentRecoveryPanel } from "@/features/payments/components/PaymentRecoveryPanel";
import { orderRepository, type PaymentDisplayStatus } from "@/features/orders";
import {
  type CompletionScope,
  captureCompletionScope,
  cashSubmissionScope,
  isCompletionScopeValid,
} from "@/features/checkout/state/checkoutCompletionScope";
import type { Order } from "@/features/orders/models";
import {
  classifyResumableOrder,
  isTerminalResumeRefusal,
} from "@/features/payments/utils/resumeOrder";
import {
  resumedOrderGstIsExclusive,
  resumeContextFromOrder,
  resumeDisplayTotals,
} from "@/features/payments/utils/resumeContext";
import {
  persistPaymentReconciliation,
  clearPaymentReconciliation,
  hydratePaymentReconciliation,
  loadPaymentReconciliation,
  computeBasketHash,
  isBasketEmpty,
} from "@/features/payments/state/paymentStore";

/**
 * P1-14: order/payment failures arrive in two flavours. `ordersService` and
 * `PaymentRepository` return copy written for customers — MISSING_AUTH,
 * AUTH_CHANGED, PERSIST_FAILED ("…the kitchen never received it…") and
 * PAYMENT_RECONCILIATION_PENDING ("Do not pay again.") — while
 * `CartRepository`'s pricing catch and `paymentsService`'s transport catch
 * wrap raw exception text in `PRICING_CALCULATION_ERROR` / `GATEWAY_ERROR`.
 * Only the curated codes below pass through verbatim; every other code is
 * logged and mapped, so raw exception text can never reach the failure panel
 * or a toast.
 */
const CURATED_ORDER_FAILURE_CODES = new Set([
  "MISSING_AUTH",
  "MISSING_CONTEXT",
  "AUTH_CHANGED",
  "PERSIST_FAILED",
  "PAYMENT_RECONCILIATION_PENDING",
  "INVALID_AMOUNT",
  // Money-time refusals from the pricing engine (409). Their messages are
  // static, customer-readable sentences, so pass them verbatim instead of
  // collapsing into a generic failure. They only reach here when the create
  // order transport preserves the server's structured code.
  "ITEM_UNAVAILABLE",
  "ITEM_PRICE_UNVERIFIED",
  // F2 (staging 2026-11-21, Test 9): the outlet is closed, so the server
  // refuses the gateway order. Its sentence is the honest thing to show.
  "STORE_CLOSED",
  // Launch policy: delivery must be paid online. The server's sentence says so
  // and says nothing was charged; `describePaymentFailure` mirrors that.
  "COURIER_COD_DISABLED",
]);

/** Error code for the sanitizing logger; raw exception text is never logged. */
function paymentErrorCode(error: unknown, fallback: string): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && code ? code : fallback;
}

function orderFailureMessage(error: { code: string; message: string }): string {
  if (CURATED_ORDER_FAILURE_CODES.has(error.code)) return error.message;
  logger.error("payment.order_failed", error, { code: error.code });
  return toUserMessage(error);
}

/**
 * R5-B2. Account-only fence for an OLD order (resume / cancel): paying an
 * existing order must not depend on the cart or draft on screen now. The
 * identity epoch still catches logout followed by login as the same uid.
 */
function isSameAccountIdentity(scope: CompletionScope): boolean {
  const live = captureCompletionScope();
  return live.uid === scope.uid && live.identityEpoch === scope.identityEpoch;
}

/**
 * Reactive read of the auth identity epoch for route-local cleanup. Hermetic
 * harnesses may mock the auth store without this export, so absence degrades
 * to `undefined` while the uid dependency still fences account switches.
 */
function readIdentityEpoch(): number | undefined {
  try {
    const accessor = (authStoreModule as unknown as { currentIdentityEpoch?: () => unknown })
      .currentIdentityEpoch;
    const value = typeof accessor === "function" ? accessor() : undefined;
    return typeof value === "number" && Number.isFinite(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

interface BoundSubmission {
  scope: CompletionScope;
  accountOnly: boolean;
}

/** Full scope for a fresh submission; account-only for an existing order. */
function isLiveSubmission(submission: BoundSubmission | null): boolean {
  if (!submission) return false;
  return submission.accountOnly
    ? isSameAccountIdentity(submission.scope)
    : isCompletionScopeValid(submission.scope);
}

export const Route = createFileRoute("/payment")({
  // CUS-16 resume: an unpaid order's "Complete payment" opens /payment with
  // the existing order id so the gateway binds to it instead of minting a
  // second order.
  validateSearch: (search: Record<string, unknown>) => ({
    orderId: typeof search.orderId === "string" ? search.orderId : undefined,
  }),
  head: () => ({
    meta: [
      { title: "Payment — Burgonomics" },
      { name: "description", content: "Complete your Burgonomics order securely." },
    ],
  }),
  component: PaymentPage,
});

function PaymentPage() {
  const navigate = useNavigate();
  const hydrated = useHydrated();
  const persistHydrated = useCartPersistHydrated();
  // Test harnesses may mount this component without a router context; the
  // resume id is optional, so a missing hook simply means a normal checkout.
  const search =
    (Route as unknown as { useSearch?: () => { orderId?: unknown } }).useSearch?.() ?? {};
  const resumeOrderId =
    typeof search.orderId === "string" && search.orderId.trim() ? search.orderId.trim() : undefined;

  const lines = useCartStore((s) => s.lines);
  const promo = useCartStore((s) => s.promo);
  const itemCount = useCartStore(selectItemCount);
  const activeStore = useStoreSelection((s) => s.activeStore);
  const fulfillment = useStoreSelection((s) => s.fulfillment);
  const isAuthenticated = useAuthStore(selectIsAuthenticated);
  const isBootstrapped = useAuthStore((s) => s.isBootstrapped);
  const user = useAuthStore((s) => s.user);
  const authUid = user?.id ?? null;
  // Re-read on every auth-store re-render: a same-uid OTP re-login advances the
  // epoch without changing `user.id`.
  const identityEpoch = readIdentityEpoch();

  const status = usePaymentStore((s) => s.status);
  const method = usePaymentStore((s) => s.method);
  const order = usePaymentStore((s) => s.order);
  const failure = usePaymentStore((s) => s.failure);
  const reconciliationPending = usePaymentStore((s) => s.reconciliationPending);
  const reconciliationReason = usePaymentStore((s) => s.reconciliationReason);
  // Hydrated from the persisted reconciliation record on reload — the ids the
  // recovery surface must keep showing when in-memory failure/order are gone.
  const storeInternalOrderId = usePaymentStore((s) => s.internalOrderId);
  const storeGatewayOrderId = usePaymentStore((s) => s.gatewayOrderId);
  const setStatus = usePaymentStore((s) => s.setStatus);
  const setMethod = usePaymentStore((s) => s.setMethod);
  const setOrder = usePaymentStore((s) => s.setOrder);
  const setFailure = usePaymentStore((s) => s.setFailure);
  const setVerification = usePaymentStore((s) => s.setVerification);
  const resetPayment = usePaymentStore((s) => s.reset);

  const selectedAddress = useAddressStore(selectSelectedAddress);
  const orderNotes = useCheckoutStore((s) => s.orderNotes);
  const deliveryInstructions = useCheckoutStore((s) => s.deliveryInstructions);
  const pickupInstructions = useCheckoutStore((s) => s.pickupInstructions);
  const diningNotes = useCheckoutStore((s) => s.diningNotes);

  /* ── CUS-16 resume: bill the ORDER, never the cart ─────────────────────
   * The customer reaches this screen from "Complete payment" on an unpaid
   * order, and by then the cart is usually empty. The document is loaded
   * first; everything below prices, displays and charges THAT document. */
  const [resumeOrder, setResumeOrder] = React.useState<Order | null>(null);
  const [resumeStatus, setResumeStatus] = React.useState<
    "idle" | "loading" | "loaded" | "error" | "unavailable"
  >("idle");
  const [resumeError, setResumeError] = React.useState<string | null>(null);
  const [resumeReload, setResumeReload] = React.useState(0);

  const resume = React.useMemo(() => resumeContextFromOrder(resumeOrder), [resumeOrder]);
  const resumeState = resumeOrder ? classifyResumableOrder(resumeOrder) : null;

  // The outlet / mode / lines / address this screen must bill: the order's
  // when resuming, the live cart's otherwise.
  const billingLines = resume ? resume.cart.lines : lines;
  const billingFulfillment = resume ? resume.fulfillment : fulfillment;
  const billingStore = resume ? resume.store : activeStore;
  const billingAddress = resume ? resume.address : selectedAddress;
  const billingItemCount = resume
    ? billingLines.reduce((sum, line) => sum + (Number(line.quantity) || 0), 0)
    : itemCount;
  const billingPromo = resume ? (resume.cart.promo ?? null) : promo;

  const feesOverride = React.useMemo(() => {
    if (!resume) return undefined;
    return {
      storeId: resume.store.id,
      branchId: resume.branchId,
      fulfillment: resume.fulfillment,
      dropLat: typeof resume.address?.lat === "number" ? resume.address.lat : null,
      dropLng: typeof resume.address?.lng === "number" ? resume.address.lng : null,
    };
  }, [resume]);

  // R8: the payment screen re-quotes on entry/address change/expiry and gates
  // PAY on a live server quote (cash included).
  const {
    state: feesState,
    view: quoteView,
    refresh: refreshQuote,
  } = useCheckoutFees(feesOverride);

  const [totals, setTotals] = React.useState<CartTotals | null>(null);
  // Audit 2026-12-01 §1: `burg.cart` line prices are caller-supplied (the
  // device-local cart is writable) until the living menu confirms them on this
  // mount. /payment is a public route, so a deep link with a tampered ₹1 line
  // must never present that figure as the payable bill.
  const [pricesVerified, setPricesVerified] = React.useState(false);
  const [repriceFailed, setRepriceFailed] = React.useState(false);
  const [repriceAttempt, setRepriceAttempt] = React.useState(0);
  // Authoritative-quote acceptance, same rule as checkout.tsx: the gateway
  // opens on the SERVER's validated amount, so a differing displayed total
  // must be accepted by the customer first. No rate is invented and no fee is
  // sent — we only surface the server's quote before money moves.
  const [repricePrompt, setRepricePrompt] = React.useState<{
    displayed: number;
    authoritative: number;
    // The fresh breakdown behind `authoritative`, held in the prompt and
    // applied to `totals` ONLY on acceptance. Overwriting `totals` before
    // the customer confirms would leave a declined total on screen — and
    // the next Pay would then see displayed === fresh and submit it
    // without acceptance ever happening.
    freshTotals?: CartTotals;
    // Scope of the submission that earned the prompt; Continue must bind to
    // it rather than re-reading a cart/note edited while the dialog is open.
    cash?: { attemptId: string; paise: number; scope: CompletionScope | null };
  } | null>(null);
  // A confirmed order with a stale submission scope is terminal: its id is
  // shown and no further PAY can create a second order.
  const [terminalOrderId, setTerminalOrderId] = React.useState<string | null>(null);
  // Gateway payment id recovered after a reload (the in-memory failure that
  // carried it is gone). Shown on the recovery panel / support link so the
  // reference survives the reload that interrupted verification.
  const [recoveredPaymentId, setRecoveredPaymentId] = React.useState<string | null>(null);
  const reloadRecheckFor = React.useRef<string | null>(null);
  // Recovery panel's "Check payment status": re-runs the SAME reload recheck
  // against the server (never a new payment). The ref is the synchronous
  // no-double-fire guard; the state drives the visible progress.
  const [recheckRequest, setRecheckRequest] = React.useState(0);
  const manualRecheckRef = React.useRef(false);
  const [recheckInFlight, setRecheckInFlight] = React.useState(false);
  const requestRecoveryRecheck = React.useCallback(() => {
    if (manualRecheckRef.current || recheckInFlight) return;
    manualRecheckRef.current = true;
    setRecheckInFlight(true);
    reloadRecheckFor.current = null;
    setRecheckRequest((n) => n + 1);
  }, [recheckInFlight]);
  // CUS-11: the accepted server total is what the To Pay bar must show while
  // Razorpay is open (display only; the gateway already has this amount).
  const [acceptedServerTotal, setAcceptedServerTotal] = React.useState<number | null>(null);
  // The exact server total already accepted, so the structural display/charge
  // divergence does not prompt again on re-entry.
  const acceptedServerAmount = React.useRef<number | null>(null);
  // A NEW server quote invalidates a total accepted against the previous one.
  // Without this, a quote refresh moved BOTH the fresh totals and the server
  // amount together, so `needsRepriceAcceptance` stayed false and the gateway
  // could open on an amount the customer never saw.
  const lastAcceptedQuoteId = React.useRef<string | null>(null);
  // P3-3: read the quote through the store-checked view, so a ready quote left
  // over from another outlet can never keep a previously accepted amount alive.
  const acceptedQuoteId = quoteView.status === "ready" ? (quoteView.deliveryQuoteId ?? null) : null;
  React.useEffect(() => {
    if (!acceptedQuoteId) return;
    if (lastAcceptedQuoteId.current !== null && lastAcceptedQuoteId.current !== acceptedQuoteId) {
      acceptedServerAmount.current = null;
      setAcceptedServerTotal(null);
    }
    lastAcceptedQuoteId.current = acceptedQuoteId;
  }, [acceptedQuoteId]);
  // M5: the SERVER total a customer reconfirmed after a cash PRICE_CHANGED, in
  // paise. The repository posts this exact number instead of the stale cart one.
  const acceptedCashTotalPaise = React.useRef<number | null>(null);
  // A cash PRICE_CHANGED decline whose attempt cannot be proven safe to
  // retire must keep the cash tender (and its preserved attempt) instead of
  // switching to online, where a tap could replay it. Cleared only by an
  // explicit method change in the list, mirroring checkout.tsx.
  const cashRetirementBlocked = React.useRef(false);
  // CUS-09: the internal `orders/{id}` document AND the Razorpay order minted
  // by the attempt that raised the reprice prompt. Accepting the new total must
  // CONTINUE from this exact pair. Re-running the place-order path wrote the
  // same `orders/{id}` again — firestore.rules allow create only, so the SDK
  // was denied "Missing or insufficient permissions", the customer saw
  // PERSIST_FAILED and Razorpay never opened (live run 3).
  const pendingGatewayOrder = React.useRef<PaymentOrder | null>(null);
  // R8: true when the visible price dialog came from a 409 delivery-quote
  // refusal (no gateway order yet), so Continue must re-create instead of open.
  const quoteRepricePrompt = React.useRef(false);
  // M4 fail-closed: when the totals computation fails there is no honest
  // amount to charge, so PAY must say why and offer a retry instead of
  // disabling silently behind a fabricated ₹0.
  const [totalsFailed, setTotalsFailed] = React.useState(false);
  // Hoisted above the early returns below: a hook below a conditional return
  // flips the hook count between renders (guest/empty → authed+filled) and
  // crashes with minified React #310.
  const isOnline = useAppConfig((s) => s.isOnline);
  const connectionStatusKnown = useAppConfig((s) => s.connectionStatusKnown);
  const browserOnlineEvidence = useAppConfig((s) => s.browserOnlineEvidence);
  // Same predicate as the store selector, expressed through field selectors so
  // route tests with a partial app-config mock keep their existing fixtures.
  // `isOnline` alone is false during an unconfirmed native cold start.
  const observedOffline =
    !isOnline && (connectionStatusKnown === true || browserOnlineEvidence === false);
  const [preflightIssue, setPreflightIssue] = React.useState<string | null>(null);
  const [abandonmentOpen, setAbandonmentOpen] = React.useState(false);
  // True only after the SERVER proves the dismissed attempt captured no
  // money (live-gateway non-capture at verification, or a server order
  // already marked payment-failed with no transaction/reconciliation).
  // A modal dismissal alone never sets this: the success callback may have
  // been lost after capture, so Retry stays hidden until proof arrives.
  const [abandonmentUncapturedProven, setAbandonmentUncapturedProven] = React.useState(false);
  // Loop 11: synchronous re-entry guard — status flips async, so rapid
  // double-tap fires startPayment twice (double charge) before the button
  // shows loading. Reset on every terminal status below.
  const payInFlight = React.useRef(false);
  // Cross-tab Razorpay modal lock, held from just before the modal opens until
  // this attempt reaches a terminal status. Same rule as /checkout: two tabs
  // may hold the same account/outlet, so only one modal may be payable.
  const gatewayTabLockRef = React.useRef<{ release: () => void } | null>(null);
  const releaseGatewayTabLock = React.useCallback(() => {
    const lock = gatewayTabLockRef.current;
    gatewayTabLockRef.current = null;
    lock?.release();
  }, []);
  React.useEffect(() => () => releaseGatewayTabLock(), [releaseGatewayTabLock]);
  // R5-B2: identity of the in-flight gateway submission. Captured before each
  // money await and handed to callbacks, so a late result from an obsolete
  // attempt cannot publish into a newer basket or account lifetime.
  const boundSubmission = React.useRef<BoundSubmission | null>(null);
  // Route-local identity tracker: an ACCOUNT change must drop resume/gateway/
  // reprice state that could belong to another person. Same-uid re-login is
  // fenced by the completion-scope epoch instead, so a just-received cash
  // receipt stays visible for its owner.
  const observedIdentity = React.useRef<string | null | undefined>(undefined);
  // R5-B4: a callback owns the shared re-entry guard only while it is still the
  // bound submission. A late callback from a superseded attempt may neither
  // clear a newer attempt's guard nor publish into its state.
  const ownsBoundSubmission = (submission: BoundSubmission | null) =>
    boundSubmission.current === submission;

  // Auth guard — send guests to login with return-to-payment.
  React.useEffect(() => {
    if (!hydrated || !isBootstrapped) return;
    if (!isAuthenticated) {
      void navigate({
        to: "/auth/login",
        replace: true,
        // Keep the resume id across sign-in, or the next attempt would mint a
        // second order instead of paying the abandoned one.
        search: {
          redirect: resumeOrderId
            ? `/payment?orderId=${encodeURIComponent(resumeOrderId)}`
            : "/payment",
        },
      });
    }
  }, [hydrated, isBootstrapped, isAuthenticated, navigate]);

  // Reset residual state on entry so the UI doesn't show a stale success/fail.
  // Reconciliation is the deliberate exception: it is reload/navigation-safe
  // (A08 B9), so an unresolved record for THIS user is re-hydrated right after
  // the reset and the screen opens on the recovery panel instead of a pay
  // button that would start a second payment.
  React.useEffect(() => {
    resetPayment();
    hydratePaymentReconciliation(useAuthStore.getState().user?.id ?? null);
    return () => {
      const s = usePaymentStore.getState();
      if (s.status === "preparing" || s.status === "waiting" || s.status === "retrying") {
        usePaymentStore.getState().setStatus("idle");
      }
    };
  }, [resetPayment]);

  // Account switch while this route stays mounted (another tab signs in as a
  // different uid, or an auth-state clear) must not leave the previous
  // account's resume order, gateway order, reprice prompt, accepted totals or
  // submission binding on screen or payable. A same-uid re-login is fenced by
  // the completion-scope epoch, so its own receipt/recovery state is retained.
  React.useEffect(() => {
    const previous = observedIdentity.current;
    if (previous === undefined) {
      observedIdentity.current = authUid;
      return;
    }
    if (previous === authUid) return;
    observedIdentity.current = authUid;

    payInFlight.current = false;
    releaseGatewayTabLock();
    // Keep `boundSubmission` for an already-open modal: its later success must
    // still persist the uid-scoped gateway proof BEFORE the identity fence.
    // The old scope cannot publish/finalize under the new account.
    pendingGatewayOrder.current = null;
    quoteRepricePrompt.current = false;
    acceptedServerAmount.current = null;
    acceptedCashTotalPaise.current = null;
    cashRetirementBlocked.current = false;
    lastAcceptedQuoteId.current = null;
    reloadRecheckFor.current = null;
    manualRecheckRef.current = false;
    setRecheckInFlight(false);
    setResumeOrder(null);
    setResumeStatus("idle");
    setResumeError(null);
    setRepricePrompt(null);
    setTerminalOrderId(null);
    setRecoveredPaymentId(null);
    setAcceptedServerTotal(null);
    setTotals(null);
    setPricesVerified(false);
    setRepriceFailed(false);
    setTotalsFailed(false);
    setPreflightIssue(null);
    setAbandonmentOpen(false);
    setAbandonmentUncapturedProven(false);
    resetPayment();
    hydratePaymentReconciliation(authUid);
  }, [
    authUid,
    resetPayment,
    setAbandonmentOpen,
    setAbandonmentUncapturedProven,
    releaseGatewayTabLock,
  ]);

  // Reload on the gateway-return route: a reload between Razorpay returning
  // and verification settling loses the in-memory callback. Re-verify
  // SERVER-side (the persisted gateway proof, or the server order document
  // when only a reconciliation record survives) BEFORE showing success or
  // clearing the reconciliation guard. Any failed/unavailable verification
  // keeps the guard, PAY disabled, and the recovery panel with support —
  // never a retry that could charge again.
  React.useEffect(() => {
    if (!hydrated || !isBootstrapped || !isAuthenticated) return;
    const uid = useAuthStore.getState().user?.id ?? null;
    const manual = manualRecheckRef.current;
    if (!uid) {
      if (manual) {
        manualRecheckRef.current = false;
        setRecheckInFlight(false);
      }
      return;
    }
    if (!manual && reloadRecheckFor.current === uid) return;
    const repo = paymentRepository as typeof paymentRepository & {
      loadPendingGatewayResult?: typeof paymentRepository.loadPendingGatewayResult;
      clearPendingGatewayResult?: typeof paymentRepository.clearPendingGatewayResult;
    };
    const existingPending =
      typeof repo.loadPendingGatewayResult === "function"
        ? repo.loadPendingGatewayResult(uid)
        : null;
    const existingRecord = loadPaymentReconciliation(uid);
    const liveCartForBootstrap =
      typeof useCartStore.getState === "function" ? useCartStore.getState() : { lines, promo };
    const bootstrapBasketHash = resumeOrderId
      ? null
      : computeBasketHash(liveCartForBootstrap.lines, liveCartForBootstrap.promo?.code ?? null);
    const pendingInternalOrderId =
      typeof (orderRepository as { pendingOnlineOrderId?: () => string | null })
        ?.pendingOnlineOrderId === "function"
        ? orderRepository.pendingOnlineOrderId()
        : null;
    const promoted = bootstrapInterruptedPayment({
      uid,
      resumeOrderId,
      basketHash: bootstrapBasketHash,
      pendingInternalOrderId,
      storeInternalOrderId: existingRecord?.internalOrderId ?? storeInternalOrderId ?? null,
      hasPendingResult: Boolean(existingPending),
      hasActiveReconciliation: Boolean(existingRecord && !existingRecord.finalizedOrderId),
      persistPendingResult: (targetUid, result, hash) => {
        repo.persistPendingGatewayResult?.(targetUid, result, hash);
      },
    });
    const pending =
      promoted?.kind === "redirect" ? promoted.paymentResult : existingPending;
    const record =
      loadPaymentReconciliation(uid) ??
      (promoted
        ? {
            internalOrderId: promoted.internalOrderId,
            gatewayOrderId: promoted.gatewayOrderId,
            reason: "PAYMENT_SYNC_PENDING",
            basketHash: bootstrapBasketHash,
            ...(promoted.kind === "redirect"
              ? { paymentId: promoted.paymentResult.paymentId }
              : {}),
          }
        : existingRecord);
    if (!pending && !record) {
      reloadRecheckFor.current = uid;
      if (manual) {
        manualRecheckRef.current = false;
        setRecheckInFlight(false);
      }
      return;
    }
    reloadRecheckFor.current = uid;
    const scope = captureCompletionScope();
    let cancelled = false;
    void (async () => {
      const internalId =
        pending?.internalOrderId ?? record?.internalOrderId ?? storeInternalOrderId ?? null;
      const gatewayId = pending?.orderId ?? record?.gatewayOrderId ?? storeGatewayOrderId ?? null;
      if (pending) {
        setRecoveredPaymentId(pending.paymentId);
        if (pending.internalOrderId)
          usePaymentStore.getState().setInternalOrderId(pending.internalOrderId);
        usePaymentStore.getState().setGatewayOrderId(pending.orderId);
      }
      // Guard stays UP for the whole recheck: PAY must not open while the
      // outcome is still unproven.
      const reason0: RecoveryReason =
        record && isRecoveryReason(record.reason) ? record.reason : "PAYMENT_SYNC_PENDING";
      usePaymentStore.getState().setReconciliation(true, reason0, internalId, gatewayId);
      setStatus("waiting");

      const keepRecovery = (reason: RecoveryReason, paymentId: string | null) => {
        if (cancelled || !isSameAccountIdentity(scope)) return;
        usePaymentStore.getState().setReconciliation(true, reason, internalId, gatewayId);
        const pendingBasketHash =
          pending && "basketHash" in pending ? (pending.basketHash ?? null) : null;
        const recordFinalizedOrderId =
          record && "finalizedOrderId" in record ? (record.finalizedOrderId ?? null) : null;
        persistPaymentReconciliation(uid, {
          internalOrderId: internalId,
          gatewayOrderId: gatewayId,
          reason,
          basketHash: pendingBasketHash ?? record?.basketHash ?? null,
          finalizedOrderId: recordFinalizedOrderId,
          // Keep the gateway payment reference in the DURABLE record: if the
          // in-memory proof is later cleared, support otherwise has no way to
          // locate a charge the customer may already have paid.
          ...(paymentId ? { paymentId } : {}),
        });
        setRecoveredPaymentId(paymentId);
        setStatus("waiting");
        setFailure({
          code: reason,
          message: describePaymentRecovery(reason).body,
          retryable: false,
          paymentId: paymentId ?? undefined,
        });
      };
      const clearGuardAndSucceed = (orderId: string) => {
        // Read the LIVE cart at success time, not the render closure. The
        // guard is scoped to the PAID basket (its hash was persisted with
        // the gateway return): only an empty cart, or a cart proven to be a
        // DIFFERENT basket, may release the durable guards. A non-empty
        // cart matching the paid hash — or a legacy record with no hash to
        // prove it is new — keeps a durable do-not-pay marker, so a reload
        // or /checkout cannot re-offer the same basket for a second charge.
        const liveState =
          typeof useCartStore.getState === "function" ? useCartStore.getState() : null;
        const liveLines = liveState?.lines ?? lines ?? [];
        const liveCartIsEmpty = isBasketEmpty(liveLines);
        const liveBasketHash = computeBasketHash(liveLines, liveState?.promo?.code ?? null);
        const pendingBasketHash =
          pending && "basketHash" in pending ? (pending.basketHash ?? null) : null;
        const paidBasketHash = pendingBasketHash ?? record?.basketHash ?? null;
        const samePaidBasket =
          !liveCartIsEmpty && (paidBasketHash === null || liveBasketHash === paidBasketHash);
        if (typeof repo.clearPendingGatewayResult === "function") {
          repo.clearPendingGatewayResult(uid);
        }
        if (resumeOrderId) {
          // A RESUMED order is billed from the ORDER DOCUMENT, not the cart,
          // so the live cart is an UNRELATED basket. Stamping the cart's hash
          // as "the paid basket" blocked that cart and told the customer it
          // held the paid one. Record the order truth instead and leave the
          // cart untouched.
          clearPaymentReconciliation(uid);
          usePaymentStore.getState().clearReconciliation();
          setStatus("success");
          const message = `Order ${orderId} was already paid. Your cart was not part of that payment and is unchanged.`;
          setTerminalOrderId(orderId);
          setPreflightIssue(message);
          toast.success?.("Earlier order paid", { description: message });
          return;
        }
        if (samePaidBasket) {
          // Paid basket still in the cart: the gateway proof is spent, but
          // the reconciliation record becomes the durable marker, scoped to
          // this finalized order + basket hash.
          persistPaymentReconciliation(uid, {
            internalOrderId: orderId,
            gatewayOrderId: gatewayId,
            reason: reason0,
            basketHash: paidBasketHash ?? liveBasketHash,
            finalizedOrderId: orderId,
          });
          usePaymentStore
            .getState()
            .setReconciliation(
              true,
              reason0,
              orderId,
              gatewayId,
              paidBasketHash ?? liveBasketHash,
              orderId,
            );
          setStatus("success");
          const message = `Order ${orderId} was already paid. Your cart still holds that basket, so it cannot be paid again — open your orders, then clear or change the cart to start fresh.`;
          setTerminalOrderId(orderId);
          setPreflightIssue(message);
          toast.success?.("Earlier order paid", { description: message });
          return;
        }
        clearPaymentReconciliation(uid);
        usePaymentStore.getState().clearReconciliation();
        setStatus("success");
        if (!liveCartIsEmpty) {
          // Proven new basket: guard released, cart kept — but PAY stays
          // blocked on this mount so the customer re-enters via checkout.
          const message = `Order ${orderId} was paid, so the pending-payment check is cleared. Your new cart is kept unchanged — open your orders, then start a fresh checkout for it.`;
          setTerminalOrderId(orderId);
          setPreflightIssue(message);
          toast.success?.("Earlier order paid", { description: message });
          return;
        }
        void cartRepository.clear();
        void navigate({
          to: "/order-confirmation/$orderId",
          params: { orderId },
          replace: true,
        });
      };

      if (pending) {
        let verify: Awaited<ReturnType<typeof paymentRepository.verifyPayment>> | undefined;
        try {
          verify = await paymentRepository.verifyPayment({
            orderId: pending.orderId,
            paymentId: pending.paymentId,
            signature: pending.signature,
            method: pending.method,
            internalOrderId: pending.internalOrderId ?? undefined,
          });
        } catch {
          verify = undefined;
        }
        if (cancelled || !isSameAccountIdentity(scope)) return;
        if (!verify) {
          keepRecovery("PAYMENT_SYNC_PENDING", pending.paymentId);
          return;
        }
        const outcome = resolveVerifyOutcome({
          verify,
          internalOrderId: pending.internalOrderId,
          gatewayOrderId: pending.orderId,
          paymentId: pending.paymentId,
        });
        if (outcome.kind === "uncaptured") {
          // The server PROVED this attempt captured nothing. Keeping the
          // durable guard here would block every future basket forever, with
          // no in-app way to clear it. Release the proof records and surface
          // the honest failure; the retryable flag (not a permanent guard)
          // decides whether a fresh attempt is safe.
          if (typeof repo.clearPendingGatewayResult === "function") {
            repo.clearPendingGatewayResult(uid);
          }
          clearPaymentReconciliation(uid);
          usePaymentStore.getState().clearReconciliation();
          setStatus("idle");
          setFailure({
            code: outcome.code,
            message: outcome.message,
            retryable: outcome.retryable,
            paymentId: outcome.paymentId,
          });
          return;
        }
        if (outcome.kind !== "verified") {
          // Outcome unproven (reconciliation / gateway still processing):
          // guard stays, PAY stays disabled, support is offered — never a
          // retry-charge.
          keepRecovery(outcome.reason, pending.paymentId);
          return;
        }
        const verification = outcome.verification;
        setVerification(verification);
        let created: Awaited<ReturnType<typeof orderRepository.finalizePaidOrder>> | undefined;
        try {
          created = await orderRepository.finalizePaidOrder({
            confirmedOrderId: pending.internalOrderId ?? verification.confirmedOrderId,
            transactionId: pending.paymentId,
          });
        } catch {
          created = undefined;
        }
        if (cancelled || !isSameAccountIdentity(scope)) return;
        if (!created?.success) {
          keepRecovery("PAYMENT_SYNC_PENDING", pending.paymentId);
          return;
        }
        clearGuardAndSucceed(created.data.id);
        return;
      }

      // No surviving gateway proof (legacy record or dismissal/stall guard):
      // run the shared recheck. It reads the STRICT fresh server order first,
      // and only when that document alone proves neither paid nor uncaptured
      // does it consult the server gateway recheck endpoint (`recheckPayment`).
      // `uncaptured` still requires a second fresh order read proving
      // non-capture; pending/errors keep the guard via keepRecovery.
      if (internalId) {
        const recheckResult = await recheckDraftPayment({
          internalOrderId: internalId,
          shouldContinue: () => !cancelled && isSameAccountIdentity(scope),
        });
        if (cancelled || !isSameAccountIdentity(scope)) return;
        const recheckOrder = recheckResult.kind === "pending" ? null : recheckResult.order;
        const recheckPaymentId =
          (recheckOrder as { payment?: { transactionId?: string | null } } | null)?.payment
            ?.transactionId ?? null;

        if (recheckResult.kind === "paid") {
          const docProvenPaid =
            recheckOrder &&
            isServerPaidRecoveryOrder(recheckOrder as any) &&
            !recheckOrder.reconciliation;
          if (docProvenPaid) {
            clearGuardAndSucceed(recheckOrder.id ?? recheckResult.orderId);
            return;
          }
          let created: Awaited<ReturnType<typeof orderRepository.finalizePaidOrder>> | undefined;
          try {
            created = await orderRepository.finalizePaidOrder({
              confirmedOrderId: recheckResult.orderId,
              transactionId: recheckPaymentId ?? undefined,
            });
          } catch {
            created = undefined;
          }
          if (cancelled || !isSameAccountIdentity(scope)) return;
          if (created?.success) {
            clearGuardAndSucceed(created.data.id);
            return;
          }
          keepRecovery("PAYMENT_SYNC_PENDING", recheckPaymentId);
          return;
        }

        if (recheckResult.kind === "uncaptured") {
          clearPaymentReconciliation(uid);
          usePaymentStore.getState().clearReconciliation();
          setStatus("idle");
          setFailure({
            code: "USER_CANCELLED",
            message: "Payment not completed — you can try again.",
            retryable: true,
          });
          return;
        }
        keepRecovery(reason0, recheckPaymentId);
        return;
      }
      keepRecovery(reason0, null);
    })().finally(() => {
      // A manual run owns the panel progress until it settles: every exit
      // above (release, keep, early return) passes through here.
      if (manualRecheckRef.current) {
        manualRecheckRef.current = false;
        setRecheckInFlight(false);
      }
    });
    return () => {
      cancelled = true;
    };
    // storeInternalOrderId/storeGatewayOrderId are read once as a fallback;
    // the uid/ref guards keep this to a single recheck per account, and
    // `recheckRequest` re-runs the SAME body when the recovery panel asks.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    hydrated,
    isBootstrapped,
    isAuthenticated,
    user?.id,
    navigate,
    setStatus,
    setFailure,
    recheckRequest,
  ]);

  // CUS-16: resume an abandoned unpaid order. The internal id is bound only
  // AFTER the owner-scoped read succeeds (below); a URL id on its own must not
  // arm a gateway/persist path under a different session.

  // CUS-16 follow-up: LOAD the order the customer asked to pay. The cart is
  // usually empty here, so the document (not the cart) supplies the lines,
  // amount, address and outlet. A failed read is a failure with a retry -
  // never "nothing to pay for".
  React.useEffect(() => {
    if (!hydrated || !isBootstrapped || !isAuthenticated || !resumeOrderId) return;
    let cancelled = false;
    // R5-B2: the document read is owner-scoped, but a logout followed by a
    // login as the SAME uid advances the identity epoch without unmounting
    // this effect. Fail closed if that happened while the read was in flight.
    const resumeIdentity = captureCompletionScope();
    setResumeStatus("loading");
    setResumeError(null);
    void orderRepository
      .getOrder(resumeOrderId)
      .then((res) => {
        if (cancelled || !isSameAccountIdentity(resumeIdentity)) return;
        if (!res.success) {
          logger.error("payment.resume_order_read_failed", res.error, {
            code: paymentErrorCode(res.error, "RESUME_ORDER_READ_FAILED"),
          });
          setResumeOrder(null);
          setResumeError(toUserMessage(res));
          setResumeStatus("error");
          return;
        }
        setResumeOrder(res.data);
        if (res.data) usePaymentStore.getState().setInternalOrderId(res.data.id);
        setResumeStatus(res.data ? "loaded" : "unavailable");
      })
      .catch((err: unknown) => {
        if (cancelled || !isSameAccountIdentity(resumeIdentity)) return;
        logger.error("payment.resume_order_read_failed", err, {
          code: paymentErrorCode(err, "RESUME_ORDER_READ_FAILED"),
        });
        setResumeOrder(null);
        setResumeError("We couldn't load this order. Please check your connection and try again.");
        setResumeStatus("error");
      });
    return () => {
      cancelled = true;
    };
  }, [
    hydrated,
    isBootstrapped,
    isAuthenticated,
    authUid,
    identityEpoch,
    resumeOrderId,
    resumeReload,
  ]);

  // Loop 11: release the pay re-entry guard on every terminal status so a
  // failed/cancelled payment is retryable but never double-fired.
  const payStatus = usePaymentStore((s) => s.status);
  React.useEffect(() => {
    if (
      payStatus === "idle" ||
      payStatus === "success" ||
      payStatus === "failed" ||
      payStatus === "cancelled"
    ) {
      payInFlight.current = false;
      releaseGatewayTabLock();
    }
  }, [payStatus, releaseGatewayTabLock]);
  // Production Razorpay mode: live key required for real money movement.
  // No demo/simulation paths in production (FR-005, FR-006). Read from the
  // central config — feature code must never touch import.meta.env directly.
  const razorpayKeyId = appConfig.integrations.razorpayKeyId;
  const hasLiveRazorpayKey = !!razorpayKeyId && razorpayKeyId.startsWith("rzp_live_");
  // The "Demo payments" hint is compiled out of release bundles by Vite's
  // static `import.meta.env.DEV` branch.

  // Owner decision 2026-11-25 (#1): the delivery tip is HIDDEN at launch. It is
  // not charged by the gateway, not recorded for cash, and must never appear in
  // the amount compared against the server — so the comparison uses the server
  // bill exactly, with no tip term on either side.
  // Single source for every displayed/charged comparison: once a server
  // total is accepted it IS the bill (To Pay bar, Grand Total, COD cap and
  // reprice gates all read this); before acceptance it is the verified
  // cart/order total. The breakdown reconciles the gap via `acceptedDelta`.
  const displayedBillTotal =
    totals === null ? undefined : Math.max(0, acceptedServerTotal ?? totals.grandTotal);

  // Owner decision 2026-11-26: delivery is Razorpay-only. A server-verified
  // zero-due delivery bill still uses the cash creator with `zeroDueOnly`; it
  // is not a cash tender and must stay available.
  // One authoritative decision for rendering, the offline fallback and the
  // stale-selection correction: real bill, real fulfillment, live quote. Until
  // the bill exists cash is not offered, so a null total cannot skip the cap.
  const codAvailability =
    displayedBillTotal === undefined
      ? { allowed: false, reason: "Your bill is still being calculated." }
      : cashOnDeliveryAvailability(
          feesState,
          Math.round(displayedBillTotal * 100),
          billingFulfillment,
        );
  // No amount may be presented, and no payment may start, until the bill is
  // computed from prices the live menu confirmed on this mount.
  const billVerified = pricesVerified && !repriceFailed && !totalsFailed && totals !== null;
  const zeroDueBill = !resume && billVerified && displayedBillTotal === 0;
  React.useEffect(() => {
    // Only a NATIVE UNCONFIRMED cold start is exempt: `isOnline` is false there
    // without any answer from the plugin, so the customer's choice is left
    // alone. Once offline is actually OBSERVED, the delivery-cash correction
    // still applies — offline is not an excuse to keep a retired tender.
    if (resume || zeroDueBill || (!isOnline && !observedOffline)) return;
    // Transient unknown bill: `codAvailability` answers not-allowed for an
    // undefined total so cash is never OFFERED early, but flipping a restored
    // cash selection on that unknown would strand the customer online with a
    // stale "bill is still being calculated" alert after the real bill loads
    // under the cap. Wait for a bill; the tap-time live check re-verifies.
    if (displayedBillTotal === undefined) return;
    if (cashRetirementBlocked.current) return;
    if (method === "cash" && !codAvailability.allowed) {
      setMethod("online");
      setPreflightIssue(codAvailability.reason ?? "Delivery is paid online only.");
    }
  }, [
    method,
    codAvailability.allowed,
    codAvailability.reason,
    isOnline,
    observedOffline,
    resume,
    zeroDueBill,
    displayedBillTotal,
    setMethod,
  ]);

  const loadTotals = React.useCallback(async () => {
    try {
      // Resuming: the ORDER has fixed lines, so its stored totals are the
      // bill — the cart is never priced. Before the document arrives there is
      // no bill yet (PAY stays disabled), and no cart read is spent.
      if (resumeOrderId) {
        if (!resume) {
          setTotals(null);
          setTotalsFailed(false);
          return;
        }
        setTotals(resumeDisplayTotals(resume.totals, feesState, resume.fulfillment));
        setTotalsFailed(false);
        return;
      }
      const r = await cartRepository.calculateTotals();
      if (r.success) {
        setTotals(r.data);
        setTotalsFailed(false);
        return;
      }
      // Raw pricing diagnostics are not customer copy (P1-8): log, never show.
      logger.warn("payment.totals_failed", { code: r.error.code });
      setTotalsFailed(true);
      setTotals(null);
    } catch (e: unknown) {
      logger.warn("payment.totals_failed", {
        message: e instanceof Error ? e.message : String(e),
      });
      setTotalsFailed(true);
      setTotals(null);
    }
  }, [resume, resumeOrderId, feesState]);

  // Mount-time reprice against the living menu (same gate as checkout): until
  // it answers, the cart bill is not computed at all, so no stale figure can
  // become payable. A failed check is an error state with a retry, never a
  // licence to charge the cached price. A resumed order bills the ORDER
  // document — its prices were verified server-side, and the cart is never read.
  //
  // The line snapshot is read through a ref so the gate fires once per mount /
  // retry, not on every cart mutation.
  const linesRef = React.useRef(lines);
  linesRef.current = lines;
  React.useEffect(() => {
    if (!hydrated) return;
    if (resumeOrderId) {
      setPricesVerified(true);
      setRepriceFailed(false);
      return;
    }
    if (linesRef.current.length === 0 && !persistHydrated) return;
    let active = true;
    const verifyPrices = (
      cartRepository as {
        validateAndRefreshPriceLock?: () => Promise<
          ApiResult<{ revalidated: boolean; messages: string[] }>
        >;
      }
    ).validateAndRefreshPriceLock;
    // An empty basket has nothing to verify, and the repository answers
    // `revalidated: false` for it — treating that as a failed check would leave
    // the bill blocked once lines arrive. A partial repository double likewise
    // has nothing to verify, so the surfaces below keep their previous
    // behaviour.
    if (linesRef.current.length === 0 || typeof verifyPrices !== "function") {
      setPricesVerified(true);
      return;
    }
    setPricesVerified(false);
    setRepriceFailed(false);
    const failReprice = (reason: unknown) => {
      logger.warn("payment.price_recheck_failed", {
        message: reason instanceof Error ? reason.message : String(reason),
      });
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
  }, [hydrated, persistHydrated, lines.length, repriceAttempt, resumeOrderId]);

  React.useEffect(() => {
    if (!hydrated || !pricesVerified) return;
    void loadTotals();
  }, [hydrated, pricesVerified, lines, fulfillment, loadTotals, feesState]);

  if (!hydrated || !isBootstrapped) return <PaymentSkeleton />;
  if (!isAuthenticated) return <PaymentSkeleton />;

  /* ── CUS-16 resume gates ──────────────────────────────────────────────
   * Paying an existing order must never depend on the cart, and must never
   * offer a payment the server would refuse. Each state says exactly what is
   * true of this order; none of them is "your cart is empty". */
  if (resumeOrderId) {
    if (resumeStatus === "loading" || resumeStatus === "idle") return <PaymentSkeleton />;
    if (resumeStatus === "error") {
      return (
        <AppShell title="Payment" backTo="/orders" showTabs={false} showTopBar>
          <FailureState
            title="Couldn't load this order"
            message={resumeError ?? "We couldn't load this order. Please try again."}
            onRetry={() => setResumeReload((value) => value + 1)}
          />
        </AppShell>
      );
    }
    if (resumeStatus === "unavailable" || !resumeOrder) {
      return (
        <AppShell title="Payment" backTo="/orders" showTabs={false} showTopBar>
          <EmptyState
            title="Order not found"
            description="We couldn't find this order in your account. Open your orders to see what needs paying."
            actionLabel="View my orders"
            onAction={() => navigate({ to: "/orders" })}
          />
        </AppShell>
      );
    }
    if (resumeState && resumeState.kind !== "payable") {
      const settled = resumeState.kind === "paid";
      const atCounter = resumeState.kind === "cash";
      // A fully discounted order has nothing to charge. Saying "could not be
      // completed" would be false, and opening the gateway for ₹0 is refused
      // as INVALID_AMOUNT and marks the order payment-failed (W20-R1 F01).
      const nothingDue = resumeState.kind === "zero_due";
      const blockedReason = resumeState.kind === "blocked" ? resumeState.reason : null;
      const title = settled
        ? "This order is already paid"
        : nothingDue
          ? "No payment due"
          : atCounter
            ? "This order is paid at the counter"
            : blockedReason === "expired"
              ? "This order expired before it was paid"
              : blockedReason === "cancelled"
                ? "This order was cancelled"
                : blockedReason === "review"
                  ? "Payment is under review"
                  : "This order could not be completed";
      const description = settled
        ? "Nothing is left to pay. Open the order to follow it or see the receipt."
        : nothingDue
          ? "There is nothing left to pay for this order. Open it to follow its status, or cancel it if you no longer need it."
          : atCounter
            ? "Cash and pay-at-store orders are settled at the outlet, so there is nothing to pay online."
            : blockedReason === "expired"
              ? "Unpaid orders expire so the kitchen is never sent food nobody paid for. Place a new order to try again."
              : blockedReason === "review"
                ? "Do not pay again. Our team is reconciling a payment for this order; open it for status or contact support."
                : "No payment can be taken for this order. Open it for its full status, or contact support.";
      return (
        <AppShell title="Payment" backTo="/orders" showTabs={false} showTopBar>
          <EmptyState
            title={title}
            description={description}
            actionLabel={settled || atCounter || nothingDue ? "View order" : "View my orders"}
            onAction={() =>
              settled || atCounter || nothingDue
                ? void navigate({
                    to: "/orders/$orderId/track",
                    params: { orderId: resumeOrderId },
                  })
                : void navigate({ to: "/orders" })
            }
          />
        </AppShell>
      );
    }
  } else if (lines.length === 0 && !orderRepository.pendingCashAttempt()) {
    return (
      <AppShell title="Payment" backTo="/checkout" showTabs={false} showTopBar>
        <EmptyState
          title="Nothing to pay for"
          description="Your cart is empty. Add items to place an order."
          actionLabel="Browse menu"
          onAction={() => navigate({ to: "/menu" })}
        />
      </AppShell>
    );
  }

  /**
   * CUS-09: opens Razorpay for an order that ALREADY exists (the internal
   * `orders/{id}` doc and the gateway order were both created by
   * `createPaymentOrder`). Both the first attempt and the reprice-acceptance
   * path go through here, so exactly ONE gateway order is opened, always on the
   * server's amount (`serverOrder.amount`) — never the stale displayed total.
   */
  const openGatewayForOrder = async (serverOrder: PaymentOrder) => {
    // R5-B2: bind the callbacks to the identity that opened THIS gateway. An
    // obsolete attempt must not publish through a later, still-valid session.
    const submission = boundSubmission.current;
    // R5-B3: a stale pre-money reply releases our own spinner/guard but never
    // flips the status of a NEWER attempt that has since taken over the ref.
    const releaseStale = () => {
      // R5-B4: never clear a guard a newer submission now owns, and never flip
      // its status. Only the owning callback may release this attempt's guard.
      if (!ownsBoundSubmission(submission)) return;
      payInFlight.current = false;
      setStatus("idle");
    };
    // Cross-tab fence immediately before the modal. Contention fails soft; an
    // environment without Web Locks fails open (see gatewayTabLock).
    const tabLock = hasGatewayTabLockSupport()
      ? await acquireGatewayTabLock(gatewayTabLockKey(authUid, billingStore?.id ?? null))
      : { release: () => {} };
    if (!tabLock) {
      if (ownsBoundSubmission(submission)) {
        boundSubmission.current = null;
        payInFlight.current = false;
        setStatus("idle");
        const message =
          "A payment is already open in another tab. Finish it there before paying again.";
        setPreflightIssue(message);
        toast.info("Finish payment in the other tab", { description: message });
      }
      return;
    }
    // Replace (and release) any previous lock this route still held.
    gatewayTabLockRef.current?.release();
    gatewayTabLockRef.current = tabLock;
    setOrder(serverOrder);
    setStatus("waiting");
    try {
      await razorpayAdapter.initialize({
        order: serverOrder,
        prefill: {
          name: user?.name,
          email: (user as { email?: string } | null)?.email,
          contact: user?.phone,
        },
        theme: {
          color: "#0E4825",
        },
        internalOrderId: usePaymentStore.getState().internalOrderId ?? resumeOrderId ?? undefined,
        uid: submission?.scope.uid ?? undefined,
      });

      // R5-B3: initialize() awaits; recheck the bound submission before the
      // modal can open so a superseded attempt never starts a gateway order.
      if (!isLiveSubmission(submission)) {
        releaseStale();
        return;
      }
      await razorpayAdapter.openCheckout(
        {
          onSuccess: (result: PaymentResult) => void handleSuccess(result, submission),
          onFailure: (err) => {
            clearOpenModalMarker();
            // Every gateway callback is bound to the submission that opened
            // THIS modal; a stale one may only release its OWN re-entry guard.
            if (!ownsBoundSubmission(submission)) return;
            if (!isLiveSubmission(submission)) {
              releaseStale();
              return;
            }
            // Without a bound submission there is no identity to scope the
            // durable guard to: keep the plain, non-retryable surface.
            if (!submission) {
              setStatus("failed");
              setFailure({
                code: err.code ?? "PAYMENT_FAILED",
                message: toUserMessage(err),
                retryable: true,
              });
              return;
            }
            // Some gateway failures PROVE a decline (nothing was authorized);
            // everything else - including a gateway "success" without a
            // signature (SIGNATURE_MISSING), the generic PAYMENT_FAILED,
            // transport errors and unknown codes - proves nothing about
            // capture. Those must persist the durable do-not-pay guard instead
            // of re-arming PAY: the callback carries no payment id, so a lost
            // success leaves the only durable trace here. A reload had none,
            // and Retry re-opened the SAME gateway order for a second payment
            // on an attempt whose first outcome was unproven.
            const failureCode =
              typeof err.code === "string" && err.code.trim() ? err.code.trim() : null;
            // P1-8: a gateway description is provider text, not customer copy
            // and can carry card fragments. Log only the bounded code; the
            // customer gets the curated mapper output instead.
            logger.warn("payments.gateway_failure", { code: failureCode });
            const message = toUserMessage(err);
            if (isPreModalCheckoutError(failureCode)) {
              // Pre-modal script load failure: Razorpay never opened and no
              // payment attempt started. Never write a new reconciliation
              // record, and NEVER clear an older session's durable record
              // (that older payment still has an unresolved outcome).
              const uid = submission.scope.uid;
              const durable = uid ? loadPaymentReconciliation(uid) : null;
              if (durable && !durable.finalizedOrderId) {
                usePaymentStore
                  .getState()
                  .setReconciliation(
                    true,
                    durable.reason,
                    durable.internalOrderId,
                    durable.gatewayOrderId,
                    durable.basketHash,
                    durable.finalizedOrderId,
                  );
                setStatus("waiting");
                setFailure({
                  code: "PAYMENT_SYNC_PENDING",
                  message: describePaymentRecovery("PAYMENT_SYNC_PENDING").body,
                  retryable: false,
                });
                return;
              }
              const sdkMessage =
                "Checkout could not load — check your connection and tap Pay to try again.";
              setStatus("failed");
              setFailure({
                code: failureCode ?? "SDK_LOAD_FAILED",
                message: sdkMessage,
                retryable: true,
              });
              toast.error("Checkout could not load", { description: sdkMessage });
              return;
            }
            if (isProvenGatewayDecline(failureCode)) {
              const uid = submission.scope.uid;
              const durable = uid ? loadPaymentReconciliation(uid) : null;
              if (durable && !durable.finalizedOrderId && uid) {
                clearPaymentReconciliation(uid);
              }
              setStatus("failed");
              setFailure({ code: failureCode ?? "PAYMENT_FAILED", message, retryable: true });
              toast.error("Payment failed", { description: message });
              return;
            }

            const failureUid = submission.scope.uid;
            if (!failureUid) {
              // No attributable identity: keep the plain, non-retryable
              // surface rather than arming a retry we cannot durably guard.
              setStatus("waiting");
              setFailure({
                code: failureCode ?? "PAYMENT_SYNC_PENDING",
                message:
                  "We could not confirm whether this payment completed. Check your order history before paying again.",
                retryable: false,
              });
              return;
            }
            const internalOrderId =
              usePaymentStore.getState().internalOrderId ?? resumeOrderId ?? null;
            const gatewayOrderId =
              serverOrder.orderId ??
              serverOrder.razorpayOrderId ??
              usePaymentStore.getState().gatewayOrderId ??
              null;
            const failureCart =
              typeof useCartStore.getState === "function"
                ? useCartStore.getState()
                : { lines: billingLines, promo: billingPromo };
            const basketHash = computeBasketHash(
              failureCart.lines,
              failureCart.promo?.code ?? billingPromo?.code ?? null,
            );
            try {
              persistPaymentReconciliation(failureUid, {
                internalOrderId,
                gatewayOrderId,
                reason: "PAYMENT_SYNC_PENDING",
                // On a resumed order the cart is NOT the billed basket.
                basketHash: resumeOrderId ? null : basketHash,
              });
            } catch {
              // Storage unavailable: the in-memory guard below still blocks.
            }
            usePaymentStore
              .getState()
              .setReconciliation(
                true,
                "PAYMENT_SYNC_PENDING",
                internalOrderId,
                gatewayOrderId,
                basketHash,
              );
            const recoveryCopy = describePaymentRecovery("PAYMENT_SYNC_PENDING");
            setStatus("waiting");
            setFailure({
              code: "PAYMENT_SYNC_PENDING",
              message: recoveryCopy.body,
              retryable: false,
            });
            toast.info(recoveryCopy.title, { description: recoveryCopy.body });
          },
          onCancel: () => {
            clearOpenModalMarker();
            if (!ownsBoundSubmission(submission)) return;
            if (!isLiveSubmission(submission)) {
              releaseStale();
              return;
            }
            if (!submission) return;
            // Razorpay fires `modal.ondismiss` even after `payment.failed`,
            // so a real failure must never be relabelled as "user cancelled":
            // that would hide the failure reason and re-offer a retry that
            // cannot succeed. Keep the harder failure state. The same goes
            // once verification has already succeeded or reconciled.
            const liveStatus = usePaymentStore.getState().status;
            if (liveStatus === "failed" || liveStatus === "success") return;
            if (usePaymentStore.getState().reconciliationPending) return;
            // A persisted pending gateway result means the success callback
            // DID arrive and verification owns the outcome (it may still
            // publish verified / uncaptured / reconciliation for this
            // attempt). Never clobber that with a local "cancelled": show
            // the unknown-outcome sheet and let verification resolve it.
            const pendingRepo = paymentRepository as typeof paymentRepository & {
              loadPendingGatewayResult?: typeof paymentRepository.loadPendingGatewayResult;
            };
            const pendingResult =
              typeof pendingRepo.loadPendingGatewayResult === "function"
                ? pendingRepo.loadPendingGatewayResult(submission.scope.uid)
                : null;
            setAbandonmentUncapturedProven(false);
            if (pendingResult) {
              setAbandonmentOpen(true);
              return;
            }
            // No success callback was seen — but that proves nothing about
            // capture: it may have been lost after money moved. The outcome
            // is therefore UNKNOWN, never "no amount was charged", and no
            // retry is offered until the server proves non-capture below.
            // Persist a durable uid-scoped do-not-pay record SYNCHRONOUSLY,
            // before the async server check below: a reload (resetPayment +
            // hydrate finds nothing today) or a /checkout re-entry must not
            // let the same cart start a second gateway order while capture
            // is unproven. No payment id is known on this path, so the
            // reconciliation record (not a pending gateway result) is the
            // durable trace; the server check clears it ONLY on proven
            // non-capture (failed + no transaction + no recon marker).
            const dismissalUid = submission.scope.uid;
            const dismissalInternalId =
              usePaymentStore.getState().internalOrderId ?? resumeOrderId ?? null;
            const dismissalGatewayId =
              serverOrder.orderId ??
              serverOrder.razorpayOrderId ??
              usePaymentStore.getState().gatewayOrderId ??
              null;
            const dismissalCart =
              typeof useCartStore.getState === "function"
                ? useCartStore.getState()
                : { lines: billingLines, promo: billingPromo };
            const dismissalBasketHash = computeBasketHash(
              dismissalCart.lines,
              dismissalCart.promo?.code ?? billingPromo?.code ?? null,
            );
            persistPaymentReconciliation(dismissalUid, {
              internalOrderId: dismissalInternalId,
              gatewayOrderId: dismissalGatewayId,
              reason: "PAYMENT_SYNC_PENDING",
              // On a resumed order the cart is NOT the billed basket; persisting
              // its hash made a later reload treat an unrelated cart as the
              // paid one.
              basketHash: resumeOrderId ? null : dismissalBasketHash,
            });
            usePaymentStore
              .getState()
              .setReconciliation(
                true,
                "PAYMENT_SYNC_PENDING",
                dismissalInternalId,
                dismissalGatewayId,
                dismissalBasketHash,
              );
            setStatus("cancelled");
            setFailure({
              code: "USER_CANCELLED",
              message:
                "We don't know whether this payment completed. Check your order history or contact support before paying again.",
              retryable: false,
            });
            setAbandonmentOpen(true);
            // Ask the SERVER once after dismissal via the shared recheck (strict
            // fresh order read first, then `/payments/recheckPayment` when the
            // document alone does not prove the outcome). Anything except a
            // server-corroborated non-capture keeps the durable do-not-pay
            // record persisted above.
            void (async () => {
              const internalId = dismissalInternalId;
              if (!internalId) return;
              const recheckResult = await recheckDraftPayment({
                internalOrderId: internalId,
                shouldContinue: () =>
                  ownsBoundSubmission(submission) && isSameAccountIdentity(submission.scope),
              });
              if (!ownsBoundSubmission(submission)) return;
              if (!isSameAccountIdentity(submission.scope)) return;
              if (usePaymentStore.getState().status !== "cancelled") return;

              if (recheckResult.kind === "uncaptured") {
                // Proven non-capture is the ONLY outcome that releases the
                // durable do-not-pay record for this dismissal.
                clearPaymentReconciliation(dismissalUid);
                usePaymentStore.getState().clearReconciliation();
                setAbandonmentUncapturedProven(true);
                setFailure({
                  code: "USER_CANCELLED",
                  message: "Payment not completed — you can try again.",
                  retryable: true,
                });
                return;
              }

              if (recheckResult.kind === "paid") {
                // Money moved: finalize against server truth. Only a
                // server-verified finalization may end the guard.
                let created:
                  Awaited<ReturnType<typeof orderRepository.finalizePaidOrder>> | undefined;
                try {
                  created = await orderRepository.finalizePaidOrder({
                    confirmedOrderId: recheckResult.orderId,
                  });
                } catch {
                  created = undefined;
                }
                if (!ownsBoundSubmission(submission)) return;
                if (!isSameAccountIdentity(submission.scope)) return;
                if (usePaymentStore.getState().status !== "cancelled") return;
                if (!created?.success) return;
                clearPaymentReconciliation(dismissalUid);
                paymentRepository.clearPendingGatewayResult?.(dismissalUid);
                usePaymentStore.getState().clearReconciliation();
                setAbandonmentOpen(false);
                setAbandonmentUncapturedProven(false);
                setStatus("success");
                if (!resumeOrderId) void cartRepository.clear();
                void navigate({
                  to: "/order-confirmation/$orderId",
                  params: { orderId: created.data.id },
                  replace: true,
                });
              }
              // kind === "pending": guard + non-retryable USER_CANCELLED stay.
            })();
          },
          onBridgeStalled: () => {
            // Bridge stalled without callback (e.g. UPI app switch). Money may
            // have moved: surface the do-not-pay recovery panel + manual Check
            // button and run the shared recheck — while keeping
            // `boundSubmission.current` alive so a late `handleSuccess` with a
            // genuine signature still verifies and finalizes.
            if (!ownsBoundSubmission(submission)) return;
            if (!submission) return;
            if (!isLiveSubmission(submission)) {
              releaseStale();
              return;
            }
            const pendingProofRepo = paymentRepository as typeof paymentRepository & {
              loadPendingGatewayResult?: typeof paymentRepository.loadPendingGatewayResult;
            };
            const pendingProof =
              typeof pendingProofRepo.loadPendingGatewayResult === "function"
                ? pendingProofRepo.loadPendingGatewayResult(submission.scope.uid)
                : null;
            if (pendingProof) return;
            releaseGatewayTabLock();
            const stallUid = submission.scope.uid;
            const stallStore = usePaymentStore.getState();
            const stallInternalId = stallStore.internalOrderId ?? resumeOrderId ?? null;
            const stallGatewayId =
              serverOrder.orderId ??
              serverOrder.razorpayOrderId ??
              stallStore.gatewayOrderId ??
              null;
            const stallCart =
              typeof useCartStore.getState === "function"
                ? useCartStore.getState()
                : { lines: billingLines, promo: billingPromo };
            const stallBasketHash = resumeOrderId
              ? null
              : computeBasketHash(
                  stallCart.lines,
                  stallCart.promo?.code ?? billingPromo?.code ?? null,
                );
            try {
              persistPaymentReconciliation(stallUid, {
                internalOrderId: stallInternalId,
                gatewayOrderId: stallGatewayId,
                reason: "PAYMENT_SYNC_PENDING",
                basketHash: stallBasketHash,
              });
            } catch {
              // Storage unavailable: in-memory reconciliation still blocks Pay.
            }
            stallStore.setReconciliation(
              true,
              "PAYMENT_SYNC_PENDING",
              stallInternalId,
              stallGatewayId,
              stallBasketHash,
            );
            setAbandonmentOpen(false);
            setAbandonmentUncapturedProven(false);
            setStatus("waiting");
            const stallCopy = describePaymentRecovery("PAYMENT_SYNC_PENDING");
            setFailure({
              code: "PAYMENT_SYNC_PENDING",
              message: stallCopy.body,
              retryable: false,
            });
            toast.info("Payment not confirmed yet", { description: stallCopy.body });
            requestRecoveryRecheck();
          },
          onExternalWallet: (walletName) => {
            logger.info("payment.externalWallet", { walletName });
          },
        },
        method,
      );
    } catch (err) {
      // A superseded initiation may not release the guard now owned by a newer
      // attempt. A gateway that opened before a session/basket change still
      // releases its own spinner without publishing into the newer state.
      if (!ownsBoundSubmission(submission)) return;
      if (submission && !isLiveSubmission(submission)) {
        releaseStale();
        return;
      }
      setStatus("failed");
      // Raw exception text never reaches the failure panel/toast (P1-8).
      logger.error("payment.initiation_failed", err, {
        code: paymentErrorCode(err, "PAYMENT_INIT_ERROR"),
      });
      const message = "We couldn't start the payment. Please try again.";
      setFailure({ code: "PAYMENT_INIT_ERROR", message, retryable: true });
      toast.error("Payment Error", { description: message });
    }
  };

  const finishCash = async (
    opts: {
      attemptId?: string;
      acceptedTotalPaise?: number;
      zeroDueOnly?: true;
    },
    sideEffect: { clearCart?: boolean } = {},
  ) => {
    // Every cash creator path (recovery, retry and reprice confirmation) shares
    // this boundary. Zero-due is a server-verified order, not a cash tender.
    if (!opts.zeroDueOnly && !resume) {
      const liveCod = cashOnDeliveryAvailability(
        useCheckoutStore.getState().checkoutFees,
        // A reconfirm retry carries the SERVER's paise; the displayed bill is
        // stale. `??` keeps a valid accepted zero paise distinct from absent.
        opts.acceptedTotalPaise ??
          (displayedBillTotal === undefined ? null : Math.round(displayedBillTotal * 100)),
        useStoreSelection.getState().fulfillment ?? billingFulfillment,
      );
      if (!liveCod.allowed) {
        // Atomic compare-and-retire under the account lock: only a proven-safe
        // result may switch tender. No auto-pay, no success claim on failure.
        if (opts.attemptId && opts.acceptedTotalPaise !== undefined) {
          const uid = useAuthStore.getState().user?.id ?? null;
          let safe = false;
          try {
            safe = uid
              ? await retirePriceChangedCashAttemptAtomic(
                  uid,
                  opts.attemptId,
                  opts.acceptedTotalPaise,
                )
              : false;
          } catch {
            // `safe` stays false: fail closed, no auto-pay, keep the tender.
          }
          if (!safe) {
            // Retirement was not proven safe (e.g. a newer same-attempt
            // write invalidated the decline marker): keep cash selected and
            // latch the block so no later tap can switch tender out from
            // under the preserved attempt. The accepted cash total is also
            // cleared: retained, it makes the displayed bill exceed the cap,
            // and both render-time corrections (route effect and the method
            // list's own) would immediately switch cash→online again. The
            // durable attempt in storage is untouched and still governs any
            // recovery; the latch stops a fresh cash submit meanwhile.
            cashRetirementBlocked.current = true;
            acceptedServerAmount.current = null;
            setAcceptedServerTotal(null);
            acceptedCashTotalPaise.current = null;
            setMethod("cash");
            setStatus("idle");
            setPreflightIssue(
              "We couldn't safely switch payment method. Check your orders and try again.",
            );
            return;
          }
        }
        // The cash tender is refused and (above) any attempt was retired, so
        // the accepted CASH server total must not leak into the online flow:
        // left in place, the next online tap compared the gateway's amount
        // against this stale total and raised a spurious reprice prompt
        // instead of opening checkout.
        acceptedServerAmount.current = null;
        setAcceptedServerTotal(null);
        acceptedCashTotalPaise.current = null;
        setMethod("online");
        setStatus("idle");
        setPreflightIssue(liveCod.reason ?? "Delivery is paid online only.");
        return;
      }
    }
    const routeScope = captureCompletionScope();
    const created = await orderRepository.createCashOrder(opts);
    if (!created.success) {
      if (opts.zeroDueOnly && created.error.code === "PRICE_CHANGED") {
        toast.error("This order is no longer free", {
          description: "Review your updated bill before placing it.",
        });
        setStatus("idle");
        void navigate({ to: "/checkout" });
        return;
      }
      // M5: PRICE_CHANGED carries the SERVER's authoritative breakdown.
      // Show that exact total for explicit reconfirmation; set the accepted
      // paise ONLY when the customer confirms, never when we show the prompt.
      const authoritativePaise = cashPriceChangedPaise(created.error);
      if (authoritativePaise !== null && typeof created.error.details?.attemptId === "string") {
        // Show the server number in the dialog; do NOT overwrite the cart
        // total here, or the next tap re-raises the LOCAL reprice prompt
        // instead of replaying the order with the server's paise.
        setStatus("idle");
        payInFlight.current = false;
        quoteRepricePrompt.current = true;
        setRepricePrompt({
          cash: {
            attemptId: created.error.details.attemptId,
            paise: authoritativePaise,
            scope: cashSubmissionScope() ?? captureCompletionScope(),
          },
          displayed: totals?.grandTotal ?? 0,
          authoritative: authoritativePaise / 100,
        });
        return;
      }
      setStatus("failed");
      const message = orderFailureMessage(created.error);
      setFailure({
        code: created.error.code,
        message,
        retryable: created.error.retryable !== false,
      });
      toast.error("Couldn't place order", { description: message });
      return;
    }

    if (opts.zeroDueOnly && created.data.cashDuePaise !== 0) {
      setStatus("failed");
      setFailure({
        code: "RECEIPT_UNAVAILABLE",
        message: "We couldn't confirm the zero-due order. Check your orders before trying again.",
        retryable: false,
      });
      return;
    }
    // Finish only when the submitted account lifetime, basket and draft are
    // still intact. A stale callback is terminal: show the created order id,
    // block PAY, and perform NO cart clear, navigation, reconciliation clear
    // or tender change. Never return to an ordinary payable state.
    const submitted = cashSubmissionScope() ?? routeScope;
    if (!submitted || !isCompletionScopeValid(submitted)) {
      const message = `Order ${created.data.id} was placed. Check your orders before trying again.`;
      setTerminalOrderId(created.data.id);
      setFailure({ code: "ORDER_SYNC_PENDING", message, retryable: false });
      setStatus("failed");
      return;
    }
    const reconUid = useAuthStore.getState().user?.id ?? null;
    clearPaymentReconciliation(reconUid);
    usePaymentStore.getState().clearReconciliation();
    setStatus("success");
    // M5: a 100%-discounted order is valid with zero collection due.
    if (isZeroCashDue(created.data.cashDuePaise)) {
      toast.success("No payment to collect", {
        description: "Your coupon covered the full bill — nothing is due at collection.",
      });
    }
    AudioService.playSuccess();
    void HapticService.notification("success");
    // A6-c11 item 1: NEVER clear the cart because an OLD attempt succeeded.
    if (sideEffect.clearCart !== false) void cartRepository.clear();
    void navigate({
      to: "/order-confirmation/$orderId",
      params: { orderId: created.data.id },
      replace: true,
    });
  };

  const startPayment = async () => {
    // A confirmed order whose scope went stale is terminal: no later tap may
    // re-arm PAY, even after the generic terminal-status effect releases the
    // in-flight ref.
    if (terminalOrderId) return;
    // Sync re-entry guard: a second tap before status flips must not start
    // a second payment. (Terminal statuses reset the ref, see effect below.)
    if (payInFlight.current) return;
    // Reconciliation is the money-possible state: no tap of any kind (CTA,
    // FailurePanel Retry, abandonment sheet) may start a new payment while an
    // earlier gateway outcome is unproven — including the saved-cash replay
    // below, which is what the CTA's pending-cash exemption exists to let
    // through when no money question is open. Fail closed here, at the
    // action boundary, whatever surface invoked us.
    if (usePaymentStore.getState().reconciliationPending) {
      setStatus("waiting");
      setPreflightIssue("We are confirming your earlier payment — please do not pay again.");
      return;
    }
    // Delivery cash is refused at the action boundary, before recovery or any
    // repository call. A restored/stale cash choice or an in-place mode switch
    // cannot re-open a tender the owner retired for delivery orders.
    if (!resume && cashRetirementBlocked.current && usePaymentStore.getState().method === "cash") {
      setStatus("idle");
      setPreflightIssue(
        "We couldn't safely switch payment method. Check your orders and try again.",
      );
      return;
    }
    if (!resume && !zeroDueBill) {
      const liveMethod = usePaymentStore.getState().method;
      const liveCod = cashOnDeliveryAvailability(
        useCheckoutStore.getState().checkoutFees,
        displayedBillTotal === undefined ? null : Math.round(displayedBillTotal * 100),
        useStoreSelection.getState().fulfillment ?? billingFulfillment,
      );
      if (liveMethod === "cash" && !liveCod.allowed) {
        setMethod("online");
        setStatus("idle");
        setPreflightIssue(liveCod.reason ?? "Delivery is paid online only.");
        return;
      }
    }
    // M4 r2: recover BEFORE any preflight/quote/totals check. A confirmed cash
    // id from a lost response or failed receipt read is the only proof of which
    // order was written; navigate to its receipt and never POST again.
    //
    // A6-c11 item 1: the attempt is only replayed while it still belongs to the
    // LIVE basket. An EXPIRED or basket-mismatched unconfirmed attempt is
    // retired by `pendingCashAttempt()` (it returns null), so it can never
    // re-submit an old basket. A CONFIRMED id from another basket is shown as
    // that order — and the NEW cart is left untouched, because placing the old
    // order says nothing about the basket on screen.
    const savedCash = !resume ? orderRepository.pendingCashAttempt() : null;
    if (savedCash) {
      if (savedCash.record.confirmed && !savedCash.matchesBasket) {
        setStatus("idle");
        void navigate({
          to: "/order-confirmation/$orderId",
          params: { orderId: savedCash.record.orderId },
          replace: true,
        });
        return;
      }
      payInFlight.current = true;
      try {
        // The SAVED attempt is not automatically a cash tender. Two refusals
        // must be caught HERE, before any submit:
        //  - the customer selected Pay Online: this branch used to place a COD
        //    order from an online-labelled CTA;
        //  - the live COD gate refuses the attempt (delivery, cap, disabled):
        //    `finishCash` switched to online but never retired the record, so
        //    every Pay tap repeated the refusal forever.
        const zeroDueSaved = savedCash.record.request.zeroDueOnly === true;
        if (!zeroDueSaved) {
          const liveMethod = usePaymentStore.getState().method;
          const liveCod = cashOnDeliveryAvailability(
            useCheckoutStore.getState().checkoutFees,
            displayedBillTotal === undefined ? null : Math.round(displayedBillTotal * 100),
            useStoreSelection.getState().fulfillment ?? billingFulfillment,
          );
          const tenderMismatch = liveMethod !== "cash";
          if (tenderMismatch || !liveCod.allowed) {
            const lifecycle = classifyCashLifecycle(savedCash.record);
            const provenNoWrite = lifecycle === "never-sent" || lifecycle === "settled-no-write";
            if (provenNoWrite) {
              // No order can exist: retiring lets the customer pay online now.
              clearPendingCashOrder();
              setMethod("online");
              setStatus("idle");
              setPreflightIssue(
                tenderMismatch
                  ? "The previous cash attempt was never sent, so it was cleared. You can pay online."
                  : (liveCod.reason ??
                      "Delivery is paid online only - the cash attempt was cleared."),
              );
              return;
            }
            // An outcome-unknown attempt may already be a real order: never
            // place a second (COD) order over it and never retire it on a guess.
            setMethod("online");
            setStatus("idle");
            setPreflightIssue(
              tenderMismatch
                ? "A cash order from this basket is still unconfirmed. Open My Orders to check it, or switch back to cash to finish it."
                : (liveCod.reason ??
                    "Delivery is paid online only. A cash attempt from this basket is still unconfirmed - open My Orders before paying again."),
            );
            return;
          }
        }
        await finishCash(
          savedCash.record.request.zeroDueOnly ? { zeroDueOnly: true } : {},
          // Recovery of a confirmed ZERO-due order shows its receipt but never
          // clears the cart; only a nonzero same-basket cash order may clear.
          {
            clearCart: savedCash.matchesBasket && savedCash.record.request.zeroDueOnly !== true,
          },
        );
      } finally {
        payInFlight.current = false;
      }
      return;
    }
    if (method === "cash" && !resume) {
      const recoveredId = orderRepository.pendingCashOrderId();
      if (recoveredId) {
        setStatus("idle");
        void navigate({
          to: "/order-confirmation/$orderId",
          params: { orderId: recoveredId },
          replace: true,
        });
        return;
      }
    }
    // Re-read the live selection: the outlet or mode can change after mount
    // (another tab, a menu/store switch) without this screen re-rendering.
    // A resumed order is exempt — its outlet and mode come from the document,
    // not from whatever the cart/store store currently holds.
    const liveSelection = useStoreSelection.getState();
    if (
      !resume &&
      (!liveSelection.activeStore ||
        !liveSelection.fulfillment ||
        !storeSupportsFulfillment(liveSelection.activeStore, liveSelection.fulfillment))
    ) {
      setStatus("idle");
      setPreflightIssue(
        !liveSelection.activeStore
          ? "Choose an outlet to continue."
          : !liveSelection.fulfillment
            ? "Choose how you'd like this order: delivery, takeaway or dine-in."
            : "This outlet is not offering your selected order type right now.",
      );
      return;
    }
    // CUS-16: an existing order can only be paid while it is still payable.
    // A capture that lands between the read and the tap must not be re-charged.
    if (resume && resumeState && resumeState.kind !== "payable") {
      setStatus("idle");
      setPreflightIssue(
        resumeState.kind === "paid"
          ? "This order is already paid."
          : resumeState.kind === "zero_due"
            ? "There is nothing to pay for this order."
            : "This order can no longer be paid.",
      );
      return;
    }
    // A retry must not start a payment while the bill is unknown, failed or
    // still being re-checked against the live menu — the disabled CTA alone
    // does not cover the FailurePanel Retry path.
    if (!billVerified) {
      setStatus("idle");
      setPreflightIssue(
        repriceFailed
          ? "Couldn't re-check today's prices. Please retry above."
          : totalsFailed
            ? "Couldn't compute your bill. Please retry above."
            : totals === null
              ? "Your bill is still being computed."
              : "We are re-checking today's prices. Please wait a moment.",
      );
      return;
    }
    payInFlight.current = true;
    // Belt-and-braces behind the disabled button: never fire Razorpay offline.
    if (!useAppConfig.getState().isOnline) {
      // Release the re-entry guard: `setStatus("idle")` is a no-op when the
      // status is ALREADY idle (the very common first offline tap), so the
      // terminal-status effect below never runs and the button stays dead.
      payInFlight.current = false;
      setPreflightIssue("You are offline. Reconnect to place your order.");
      setStatus("idle");
      return;
    }
    setPreflightIssue(null);
    setFailure(null);

    // R8: never start a payment without a live quote for this order type. The
    // screen may have sat open until the quote expired, so read it fresh.
    const quoteNow = deliveryQuoteView({
      state: useCheckoutStore.getState().checkoutFees,
      fulfillment: billingFulfillment,
      hasAddress: Number.isFinite(billingAddress?.lat) && Number.isFinite(billingAddress?.lng),
      // P3-3: on a resume this is the ORDER's outlet, never the store the
      // customer happened to browse before returning to the unpaid order.
      storeId: billingStore?.id ?? null,
    });
    if (!quoteNow.payEnabled) {
      payInFlight.current = false;
      setStatus("idle");
      setPreflightIssue(quoteNow.message ?? "Getting delivery price");
      if (quoteNow.canRetry || quoteNow.status === "idle" || quoteNow.status === "loading") {
        void refreshQuote();
      }
      return;
    }

    setStatus("preparing");
    setAbandonmentOpen(false);
    setAbandonmentUncapturedProven(false);

    // CUS-09: a previous tap already created the internal order AND the
    // Razorpay order and is only waiting for the customer to accept the
    // server's total (they just declined the prompt, or tapped Pay again).
    // Re-run NOTHING here: no second `orders/{id}` write (denied as an update
    // by firestore.rules), no second gateway order. Re-offer the same figure
    // and, once accepted, open the SAME gateway order.
    //
    // Only for ONLINE tender: after the customer switches to Pay at Store the
    // held gateway order must not re-open the Razorpay modal (the cash branch
    // below creates the counter order instead). The ref is kept so a later
    // switch back to online still reuses the same unpaid gateway order.
    const heldOrder = method === "cash" ? null : pendingGatewayOrder.current;
    if (heldOrder) {
      const heldAuthoritative = typeof heldOrder.amount === "number" ? heldOrder.amount : undefined;
      if (
        needsRepriceAcceptance(displayedBillTotal, heldAuthoritative, acceptedServerAmount.current)
      ) {
        // Nothing is in flight while the customer decides — never leave the
        // sync re-entry guard held behind a dialog (CUS-07).
        payInFlight.current = false;
        setStatus("idle");
        quoteRepricePrompt.current = false;
        setRepricePrompt({
          displayed: displayedBillTotal as number,
          authoritative: heldAuthoritative as number,
        });
        return;
      }
      // R5-B2: acceptance is a new submission. Bind the gateway callbacks to
      // the live identity at this instant, not to the earlier prompt render.
      boundSubmission.current = {
        scope: captureCompletionScope(),
        accountOnly: !!resume,
      };
      pendingGatewayOrder.current = null;
      await openGatewayForOrder(heldOrder);
      return;
    }

    // A known zero-due online bill uses the same server-validated zero-due
    // creator as cash checkout. Never open Razorpay or mint an unpaid draft.
    if (!resume && billVerified && displayedBillTotal === 0) {
      await finishCash({ zeroDueOnly: true });
      return;
    }
    // A resumed order with a zero live bill has nothing to charge, and the
    // zero-due creator above cannot finish an EXISTING order (it creates one
    // from the cart). Asking the gateway for a ₹0 order is refused as
    // INVALID_AMOUNT, which the repository treats as proven pre-gateway and
    // marks the order payment-failed. Stop honestly instead (W20-R1 F01).
    if (resume && billVerified && displayedBillTotal === 0) {
      payInFlight.current = false;
      setStatus("idle");
      setPreflightIssue("There is nothing to pay for this order.");
      return;
    }

    // 1. Validate common checkout requirements
    // CUS-16: a resumed order is NOT validated against the cart — the cart is
    // empty, and the document already cleared every one of these gates when it
    // was created. The server re-asserts ownership, unpaid state and price.
    let preflight: ApiResult<PaymentPreflight>;
    if (resume) {
      preflight = { success: true, data: { valid: true, issues: [] } };
    } else {
      // CUS-07: this await used to sit outside every try/catch. A preflight that
      // REJECTED (repository/store read throwing) escaped startPayment with the
      // synchronous `payInFlight` guard still held and the status stuck on
      // "preparing" — the spinner spun forever and every later tap returned
      // silently at the guard. Release the guard and surface a retryable failure:
      // no gateway has opened at this point, so nothing can have been charged.
      try {
        preflight = await paymentRepository.validateForPayment();
      } catch (err) {
        logger.error("payment.preflight_failed", err, {
          code: paymentErrorCode(err, "PREFLIGHT_ERROR"),
        });
        payInFlight.current = false;
        setStatus("failed");
        const message = "We couldn't check your order. Please try again.";
        setFailure({ code: "PREFLIGHT_ERROR", message, retryable: true });
        toast.error("Couldn't start payment", { description: message });
        return;
      }
    }
    if (!preflight.success || !preflight.data.valid) {
      payInFlight.current = false;
      setStatus("idle");
      // Curated preflight-issue copy passes through; the failure branch is
      // typed raw-capable (PaymentRepository), so it is logged + mapped.
      if (!preflight.success)
        logger.error("payment.preflight_failed", preflight.error, {
          code: paymentErrorCode(preflight.error, "PREFLIGHT_ERROR"),
        });
      const message = preflight.success
        ? (preflight.data.issues[0]?.message ?? "Something's not right — please review your order.")
        : toUserMessage(preflight.error);
      setPreflightIssue(message);
      return;
    }

    // 2. CASH FLOW (COD / Pay at Counter) - skip Razorpay completely!
    // A resumed order already chose online payment and sits unpaid on the
    // server; switching it to cash here would mint a second order.
    if (method === "cash" && !resume) {
      setStatus("waiting");

      try {
        const fresh = await cartRepository.calculateTotals();
        if (!fresh.success) {
          throw new Error("Cash bill could not be refreshed");
        }
        if (
          needsRepriceAcceptance(
            displayedBillTotal,
            fresh.data.grandTotal,
            acceptedServerAmount.current,
          )
        ) {
          // Hold the fresh bill in the prompt; do NOT overwrite `totals`
          // before acceptance. Cancelling must leave the old bill on
          // screen so the next Pay re-offers this same prompt instead of
          // silently submitting the declined total.
          payInFlight.current = false;
          setStatus("idle");
          quoteRepricePrompt.current = true;
          setRepricePrompt({
            displayed: displayedBillTotal as number,
            authoritative: fresh.data.grandTotal,
            freshTotals: fresh.data,
          });
          return;
        }
        // The SERVER creates the cash order (owner decision 2026-11-20): it
        // prices every line from the catalogue, enforces the branch's COD
        // switch + ceiling, and stamps the cash marker the kitchen and the
        // hand-over code key on. The app no longer writes this document.
        await finishCash({});
      } catch (err) {
        setStatus("failed");
        // Raw exception text never reaches the failure panel/toast (P1-8).
        logger.error("payment.cash_order_failed", err, {
          code: paymentErrorCode(err, "CASH_ORDER_ERROR"),
        });
        const message = "We couldn't place your order. Please try again.";
        setFailure({ code: "CASH_ORDER_ERROR", message, retryable: true });
        toast.error("Order failed", { description: message });
      }
      return;
    }

    // 3. ONLINE FLOW (Razorpay Checkout)
    // R5-B3: hoisted so the initiation catch can fence a superseded attempt.
    let submission = boundSubmission.current;
    try {
      // Creates the internal payment-pending order FIRST (contract §3) and
      // binds the gateway order to it — the id lives in the payment store.
      const quoteForPayment = useCheckoutStore.getState().checkoutFees;
      // P3-3: the held quote may belong to another store (payment keeps the
      // global fees state while a resume narrows the bill to the order's
      // outlet). Only pass its id when it is this bill's quote -- the
      // repository repeats the check, but a mismatched id must never even
      // reach it as a caller fallback.
      const quoteForThisBill =
        quoteForPayment.status === "ready" &&
        isCheckoutFeesUsable(quoteForPayment) &&
        billingStore != null &&
        quoteForPayment.storeId === billingStore.id;
      // R5-B2: capture the submission identity before the await and hand the
      // same value to every follow-on effect of this attempt.
      submission = {
        scope: captureCompletionScope(),
        accountOnly: !!resume,
      };
      boundSubmission.current = submission;
      const orderRes = await paymentRepository.createPaymentOrder({
        // R8/R6: the server binds the charge to this courier quote.
        deliveryQuoteId:
          billingFulfillment === "delivery" && quoteForThisBill
            ? (quoteForPayment.deliveryQuoteId ?? undefined)
            : undefined,
        // CUS-16: pay the EXISTING unpaid order; never create another one,
        // and price it from that document rather than the (usually empty) cart.
        resumeOrderId,
        resumeOrder: resumeOrder ?? undefined,
      });
      // R5-B2: a reply that lands after a cart/note/session change must not
      // publish a refusal, re-quote, prompt or open a gateway for that change.
      if (!isLiveSubmission(submission)) {
        payInFlight.current = false;
        setStatus("idle");
        return;
      }
      if (!orderRes.success) {
        // A refusal that proves this order can never be paid again (paid,
        // foreign, missing, terminal) must not be offered as a retry.
        if (isTerminalResumeRefusal(orderRes.error.code)) {
          payInFlight.current = false;
          setStatus("failed");
          const message = orderFailureMessage(orderRes.error);
          setFailure({ code: orderRes.error.code, message, retryable: false });
          toast.error("Couldn't start payment", { description: message });
          return;
        }
        // Stale/missing quote: re-quote, then show the updated figure through
        // the existing price dialog. No gateway opened, nothing was charged.
        if (billingFulfillment === "delivery" && isDeliveryQuoteRefusal(orderRes.error.code)) {
          payInFlight.current = false;
          setStatus("idle");
          setFailure(null);
          const displayed = displayedBillTotal ?? null;
          const next = await refreshQuote();
          // A resumed order has fixed lines: its bill is the document's total
          // with the server's new fee, never a cart recomputation.
          const recalculated: ApiResult<CartTotals> = resume
            ? ok(resumeDisplayTotals(resume.totals, next, resume.fulfillment))
            : await cartRepository.calculateTotals();
          // R5-B2: the re-quote belongs to the original submission. Nothing
          // from it may publish or re-enter payment on a newer basket/session.
          if (!isLiveSubmission(submission)) return;
          if (next.status !== "ready" || !recalculated.success) {
            const message =
              next.status === "unserviceable"
                ? "Delivery isn't available to this address"
                : "We couldn't get an updated delivery price. Please try again.";
            setPreflightIssue(message);
            toast.error("Delivery price unavailable", { description: message });
            return;
          }
          setTotalsFailed(false);
          setAcceptedServerTotal(null);
          acceptedServerAmount.current = null;
          if (displayed !== null && recalculated.data.grandTotal !== displayed) {
            // Same rule as the cash reprice: keep the old bill on screen and
            // hold the recalculated one in the prompt until accepted.
            quoteRepricePrompt.current = true;
            setRepricePrompt({
              displayed,
              authoritative: recalculated.data.grandTotal,
              freshTotals: recalculated.data,
            });
            return;
          }
          setTotals(recalculated.data);
          await startPayment();
          return;
        }
        setStatus("failed");
        const message = orderFailureMessage(orderRes.error);
        setFailure({
          code: orderRes.error.code,
          message,
          // A reconciliation block and a store that is not taking online
          // orders are not retryable: offering "Retry checkout" there would
          // start a second payment for money the server already has (A08 B9),
          // or invite a retry that can never succeed.
          retryable: !isNonRetryableOrderFailure(orderRes.error.code),
        });
        toast.error("Couldn't start payment", { description: message });
        // Stay on this screen: the FailurePanel below is the honest surface
        // (retry / support). Bouncing to /cart hid the real error.
        return;
      }
      // Same authoritative-quote gate as checkout.tsx: never open the gateway
      // on a number the customer was not shown. If the server's validated
      // total differs, ask for explicit acceptance first.
      const displayedTotal = displayedBillTotal;
      const authoritativeTotal =
        typeof orderRes.data.amount === "number" ? orderRes.data.amount : undefined;
      if (
        needsRepriceAcceptance(displayedTotal, authoritativeTotal, acceptedServerAmount.current)
      ) {
        // CUS-09: the internal order is already persisted and the Razorpay
        // order already exists. Hold that exact pair so acceptance CONTINUES
        // from it — re-running the place-order path rewrote `orders/{id}`
        // (an update, denied by firestore.rules) and Razorpay never opened.
        pendingGatewayOrder.current = orderRes.data;
        // Nothing is in flight while the customer reads the dialog: release the
        // sync guard so declining can never wedge the Pay button (CUS-07).
        payInFlight.current = false;
        setStatus("idle");
        quoteRepricePrompt.current = false;
        setRepricePrompt({
          // The gate only returns true when both are finite numbers.
          displayed: displayedTotal as number,
          authoritative: authoritativeTotal as number,
        });
        return;
      }

      await openGatewayForOrder(orderRes.data);
    } catch (err) {
      // R5-B4: an initiation catch from a superseded attempt may not clear the
      // guard a newer submission now holds. The hoisted submission still fences
      // a stale pre-money attempt that remains the owner.
      if (!ownsBoundSubmission(submission)) return;
      payInFlight.current = false;
      if (submission && !isLiveSubmission(submission)) {
        setStatus("idle");
        return;
      }
      setStatus("failed");
      // Raw exception text never reaches the failure panel/toast (P1-8).
      logger.error("payment.initiation_failed", err, {
        code: paymentErrorCode(err, "PAYMENT_INIT_ERROR"),
      });
      const message = "We couldn't start the payment. Please try again.";
      setFailure({ code: "PAYMENT_INIT_ERROR", message, retryable: true });
      toast.error("Payment Error", { description: message });
    }
  };

  const handleSuccess = async (result: PaymentResult, submission: BoundSubmission | null) => {
    clearOpenModalMarker();
    // R5-B4: a post-money callback from a superseded attempt owns neither the
    // guard it would release nor the right to publish into the newer attempt.
    if (!ownsBoundSubmission(submission)) return;
    // Persist the gateway proof under the SUBMITTING uid BEFORE the
    // identity/epoch fence. The session can expire while the modal is open;
    // money may already have moved, so that expiry must not erase the sole
    // client trace. Cleared only on a proven outcome below; kept through
    // reconciliation for support and for re-login recovery.
    // Contract §3: verification binds the gateway payment to the internal
    // order created before Razorpay opened (never to the gateway id alone).
    const internalOrderId = usePaymentStore.getState().internalOrderId;
    const reconUid = submission?.scope.uid ?? null;
    // Basket paid for, hashed at gateway return: the durable records below
    // are scoped to it, so a reload can tell the paid basket from a new one.
    const paidCart =
      typeof useCartStore.getState === "function" ? useCartStore.getState() : { lines, promo };
    const paidBasketHash = computeBasketHash(paidCart.lines, paidCart.promo?.code ?? null);
    paymentRepository.persistPendingGatewayResult?.(
      reconUid,
      {
        ...result,
        internalOrderId: internalOrderId ?? result.internalOrderId,
      },
      paidBasketHash,
    );
    // R5-B3: once the gateway has returned, money may have moved. Only the
    // submitting account may drive verification/finalization/reconciliation.
    // A different uid/session lifetime publishes, navigates and clears
    // nothing — but the durable proof above stays, so re-login as the payer
    // can reconcile instead of starting a second payment.
    if (!submission || !isSameAccountIdentity(submission.scope)) return;
    /**
     * Every uncertain post-gateway outcome funnels through here: persist the
     * uid-scoped reconciliation record (which blocks a new payment now and
     * after a reload) and show the recovery panel — never markPaymentFailed,
     * never clear the cart, never navigate to confirmation, never a re-pay.
     */
    const enterReconciliation = (reason: RecoveryReason, confirmedInternal?: string | null) => {
      const store = usePaymentStore.getState();
      const boundInternal = confirmedInternal ?? internalOrderId ?? store.internalOrderId ?? null;
      const boundGateway = result.orderId ?? store.gatewayOrderId ?? null;
      store.setReconciliation(true, reason, boundInternal, boundGateway, paidBasketHash);
      persistPaymentReconciliation(reconUid, {
        internalOrderId: boundInternal,
        gatewayOrderId: boundGateway,
        reason,
        basketHash: paidBasketHash,
      });
      const copy = describePaymentRecovery(reason);
      // Verification owns this outcome now: the dismissal sheet (if the
      // modal closed mid-verification) must not sit over the recovery panel.
      setAbandonmentOpen(false);
      setAbandonmentUncapturedProven(false);
      setStatus("waiting");
      setFailure({
        code: reason,
        message: copy.body,
        retryable: false,
        paymentId: result.paymentId,
      });
      toast.info(copy.title, {
        description: `${copy.body}${result.paymentId ? ` Payment ID ${result.paymentId}.` : ""}`,
      });
    };

    try {
      const verify = await paymentRepository.verifyPayment({
        ...result,
        internalOrderId: internalOrderId ?? undefined,
      });
      // R5-B5: verification awaits; a callback superseded while it was pending
      // owns neither the newer guard nor the right to publish into its state.
      // Return before any mutation — the newer attempt keeps its busy guard.
      if (!ownsBoundSubmission(submission)) return;
      // R5-B3: account-only ownership for outcomes/reconciliation. A same
      // account basket/note edit must still finalize; a changed lifetime
      // publishes nothing. The server's verification itself is untouched.
      if (!isSameAccountIdentity(submission.scope)) {
        payInFlight.current = false;
        return;
      }
      const outcome = resolveVerifyOutcome({
        verify,
        internalOrderId,
        gatewayOrderId: result.orderId,
        paymentId: result.paymentId,
      });

      if (outcome.kind === "uncaptured") {
        // Only a server-proven non-capture may flip the order to failed —
        // signature failures and unknown codes never reach here (A08 B1).
        setStatus("failed");
        setFailure({
          code: outcome.code,
          message: outcome.message,
          retryable: outcome.retryable,
          paymentId: result.paymentId,
        });
        toast.error("Payment verification failed", { description: outcome.message });
        // Server-proven non-capture: no money moved, so the persisted proof
        // is spent and the in-session retry may legitimately re-attempt.
        // This is the ONLY verification outcome that may surface Retry on
        // the dismissal sheet.
        setAbandonmentUncapturedProven(true);
        paymentRepository.clearPendingGatewayResult?.(reconUid);
        void orderRepository.markPaymentFailed(outcome.internalOrderId).catch(() => undefined);
        return;
      }

      if (outcome.kind === "reconciliation") {
        // 503 / bad signature / exhausted 202 / awaiting_capture / terminal:
        // honest recovery, no new payment.
        enterReconciliation(outcome.reason);
        return;
      }

      // Both non-verified kinds returned above, so only the verified success
      // remains; the guard keeps the fallthrough fail-closed regardless.
      if (outcome.kind !== "verified") return;
      const verification = outcome.verification;
      setVerification(verification);

      // Re-uses the SAME internal order (same id) — the paid order replaces
      // the payment-pending doc instead of creating a second one.
      const created = await orderRepository.finalizePaidOrder({
        confirmedOrderId: internalOrderId ?? verification.confirmedOrderId,
        transactionId: result.paymentId,
      });
      // R5-B5: finalization awaits too. A superseded callback may not clear a
      // guard a newer attempt now holds, so fence before the release.
      if (!ownsBoundSubmission(submission)) return;
      payInFlight.current = false;
      // R5-B3: account identity gates money-time writes; full scope gates
      // only local cleanup/navigation/reconciliation clearing.
      if (!isSameAccountIdentity(submission.scope)) return;
      // Never celebrate before the order exists: money is taken at this point,
      // so a failed create must scream, not navigate to a confirmation page.
      if (!created.success) {
        enterReconciliation("PAYMENT_SYNC_PENDING", verification.confirmedOrderId || null);
        return;
      }
      if (!isLiveSubmission(submission)) {
        // Same account, newer basket/draft: finalized exactly once, so show a
        // visible non-retryable receipt with BOTH ids and block PAY. Never
        // clear the newer cart/reconciliation or navigate to the old order.
        const message = `Order ${created.data.id} was placed; payment ${result.paymentId}. Check your orders before paying again.`;
        setTerminalOrderId(created.data.id);
        setStatus("failed");
        setFailure({
          code: "ORDER_ALREADY_PLACED",
          message,
          retryable: false,
          paymentId: result.paymentId,
        });
        // Persist under the SUBMITTING uid for reload safety. Do not flip the
        // in-memory reconciliation flag here: the visible surface must be the
        // terminal FailurePanel carrying both ids, not the generic recovery
        // panel bound to the older gateway order. PAY is already blocked by
        // the terminal id and the non-retryable failure.
        persistPaymentReconciliation(submission.scope.uid, {
          internalOrderId: created.data.id,
          gatewayOrderId: result.orderId ?? null,
          reason: "PAYMENT_SYNC_PENDING",
          basketHash: paidBasketHash,
          finalizedOrderId: created.data.id,
        });
        // Order already finalized server-side: the reload recheck resolves
        // via that order document, so the gateway proof is spent.
        paymentRepository.clearPendingGatewayResult?.(reconUid);
        toast.info("Payment received — order placed", { description: message });
        return;
      }
      clearPaymentReconciliation(reconUid);
      paymentRepository.clearPendingGatewayResult?.(reconUid);
      usePaymentStore.getState().clearReconciliation();
      setAbandonmentOpen(false);
      setAbandonmentUncapturedProven(false);
      setStatus("success");
      AudioService.playSuccess();
      void HapticService.notification("success");
      // A RESUMED order (opened from history) was not billed against this
      // device's cart, so clearing it would destroy an unrelated new basket.
      // The reload path keeps a non-empty live cart for the same reason, and
      // cash states the rule explicitly.
      if (!resumeOrderId) void cartRepository.clear();
      const orderId = created.data.id;
      void navigate({
        to: "/order-confirmation/$orderId",
        params: { orderId },
        replace: true,
      });
    } catch (err) {
      // R5-B5: the catch sits after the awaits too — a superseded callback
      // must release nothing and write nothing into a newer attempt's state.
      if (!ownsBoundSubmission(submission)) return;
      payInFlight.current = false;
      // R5-B3: guard BEFORE reconciliation/UI effects. A changed account
      // writes nothing; same-account staleness still reconciles because money
      // may have moved.
      if (!submission || !isSameAccountIdentity(submission.scope)) return;
      // Post-gateway unknown exception (verify/finalize threw after money may
      // have moved): reconciliation, never a failed state that invites re-pay.
      logger.warn("payment.post_gateway_exception", {
        message: err instanceof Error ? err.message : String(err),
      });
      enterReconciliation("PAYMENT_SYNC_PENDING");
    }
  };

  const retry = async () => {
    // CUS-07: never flip to a busy status while a payment is genuinely in
    // flight — startPayment would return at the re-entry guard and the screen
    // would stay on "retrying" forever. If nothing is in flight, startPayment
    // itself moves to "preparing", so the retry stays visibly busy.
    if (payInFlight.current) return;
    setStatus("retrying");
    await startPayment();
  };

  /**
   * F1: "Cancel order" on the failure panel. The backend has NO cancellation
   * route, so a gateway order can never actually be cancelled from the app.
   *
   * - Nothing bound at the gateway (a preflight/refusal failure): today's
   *   local exit is honest — nothing was opened, so leaving for checkout
   *   abandons nothing.
   * - A gateway order IS bound: ask first and act on the answer. Only a
   *   success may reset the attempt and leave. A refusal or a thrown transport
   *   error keeps every reference the customer and support need (gateway
   *   order, internal `orders/{id}`, failure) and says plainly that the order
   *   cannot be cancelled here — the order expires on its own. Tapping
   *   "Cancel order" is never treated as a completed cancellation, the status
   *   is never flipped to "cancelled" from here, and nothing may escape as an
   *   unhandled rejection.
   */
  const cancelAttempt = async () => {
    const boundOrder = order;
    // R5-B2: a cancel reply is only allowed to reset/navigate in the same
    // account lifetime with the same bound order it was requested for.
    const cancelIdentity = captureCompletionScope();
    if (!boundOrder) {
      resetPayment();
      void navigate({ to: resumeOrderId ? "/orders" : "/checkout" });
      return;
    }

    try {
      const cancellation = await paymentRepository.cancelPayment(boundOrder.orderId);
      if (
        !isSameAccountIdentity(cancelIdentity) ||
        usePaymentStore.getState().order?.orderId !== boundOrder.orderId
      ) {
        return;
      }
      if (!cancellation.success) {
        logger.warn("payment.cancel_refused", { code: cancellation.error.code });
        toast.info("This order can't be cancelled in the app", {
          description:
            "Unpaid orders expire automatically. If you were charged, check My Orders or contact support.",
        });
        return;
      }
      resetPayment();
      void navigate({ to: resumeOrderId ? "/orders" : "/checkout" });
    } catch (err) {
      if (
        !isSameAccountIdentity(cancelIdentity) ||
        usePaymentStore.getState().order?.orderId !== boundOrder.orderId
      ) {
        return;
      }
      // Code only: an exception message is provider/transport text, never
      // customer copy and never a log field that could carry a reference.
      const code =
        typeof (err as { code?: unknown })?.code === "string" &&
        (err as { code: string }).code.trim()
          ? (err as { code: string }).code
          : "CANCEL_REQUEST_FAILED";
      logger.warn("payment.cancel_failed", { code });
      toast.info("This order can't be cancelled in the app", {
        description:
          "Unpaid orders expire automatically. If you were charged, check My Orders or contact support.",
      });
    }
  };

  const busy = status === "preparing" || status === "waiting" || status === "retrying";
  // Recovery state — a post-gateway outcome we could not confirm (A08 B9).
  // Rendered instead of the Razorpay spinner and instead of FailurePanel.
  const recoveryReason: RecoveryReason | null =
    reconciliationPending && isRecoveryReason(reconciliationReason)
      ? reconciliationReason
      : status === "waiting" && failure && isRecoveryReason(failure.code)
        ? failure.code
        : null;
  // No new payment may start from a money-possible state. The decision lives in
  // payCtaPolicy so it is unit-tested: a pre-write refusal must not borrow the
  // reconciliation wording, and the delivery-cash refusal must not block the
  // one action that fixes it (paying online).
  const payCta = payCtaPolicy({
    status,
    failureCode: failure?.code,
    retryable: failure?.retryable,
    reconciliationPending,
  });
  const payBlocked = payCta.payBlocked;
  const onlineRequired = payCta.onlineRequired;
  // D-01: a store that is not linked to a partner branch can never pay, so the
  // button says so instead of the reconciliation "under review" copy.
  const storeNotLinked = payCta.storeNotLinked;
  const outletClosed = payCta.outletClosed;
  const eta =
    billingFulfillment === "delivery"
      ? billingStore?.etaMinutes
      : (billingStore?.pickupEtaMinutes ?? billingStore?.prepEtaMinutes);
  const grandTotal = displayedBillTotal ?? 0;
  // Gap between the accepted server total and the itemised rows (which
  // still price the old lines). Shown as its own breakdown row so the
  // rows sum to the Grand Total / To Pay figure instead of disagreeing.
  const acceptedDelta =
    totals !== null && acceptedServerTotal !== null
      ? round2(acceptedServerTotal - totals.grandTotal)
      : 0;
  // GST is ADDED at checkout on an exclusive document; a legacy document (no
  // taxModel) priced GST INSIDE its menu amounts, so its GST row is
  // informational and must not be added to the total again.
  const gstIsExclusive = totals !== null ? resumedOrderGstIsExclusive(resumeOrder, totals) : false;
  // Owner decision 2026-11-25 (#1): no tip anywhere — "To Pay" is the server's
  // (or the order document's) total, exactly.
  const finalPayable = grandTotal;

  const instructions = resume
    ? (resumeOrder?.fulfillmentInstructions ?? "")
    : fulfillment === "delivery"
      ? deliveryInstructions
      : fulfillment === "takeaway"
        ? pickupInstructions
        : diningNotes;

  const isDelivery = billingFulfillment === "delivery";
  // Delivery has no cash label at all: even a stale selection is paid online.
  const selectedCashLabel = isDelivery ? "Pay Online" : "Pay at Store";
  // Fail closed on a missing/unsupported mode: /payment is a public route, so
  // a deep link or an outlet switch while checkout was open must not authorise
  // a payment on a guessed mode. A resumed order carries its own mode.
  const fulfillmentSupported = resume
    ? true
    : !!activeStore && !!fulfillment && storeSupportsFulfillment(activeStore, fulfillment);
  const fulfillmentBlockMessage = !billingStore
    ? "Choose an outlet to continue."
    : !billingFulfillment
      ? "Choose how you'd like this order: delivery, takeaway or dine-in."
      : "This outlet is not offering your selected order type right now.";

  // The pay CTA stays in the tab order while blocked: a native `disabled`
  // button is unfocusable and its `title` reason is unreachable to keyboard
  // and touch AT. `aria-disabled` plus an associated reason keeps the block
  // perceivable while the click guard below makes it a no-op. Native
  // `disabled` remains only for the transient processing state (`busy`
  // without a block), exactly as before. The block condition reproduces the
  // previous `disabled` expression one-for-one, so no previously placeable
  // order becomes unplaceable and no blocked tap can start payment.
  // The pending-cash exemption lets a saved attempt be recovered (its receipt
  // or replay) even while the live bill/quote/offline state would block a
  // fresh payment. It must never override `payBlocked`: reconciliation (or a
  // non-retryable failure) means money may already have moved, so a button
  // labelled "Payment under review" stays a perceivable no-op instead of
  // replaying the cash attempt into a second order.
  const payCtaBlocked =
    terminalOrderId !== null ||
    payBlocked ||
    (!orderRepository.pendingCashAttempt() &&
      (!fulfillmentSupported ||
        !billVerified ||
        grandTotal < 0 ||
        !isOnline ||
        !quoteView.payEnabled));
  // The visible `title` reason, now also exposed through `aria-describedby`
  // so keyboard and touch AT can reach it. Same branches, same copy.
  const payBlockReason =
    terminalOrderId !== null
      ? `Order ${terminalOrderId} placed — do not pay again`
      : !fulfillmentSupported
        ? !fulfillment
          ? "Choose a fulfillment method"
          : fulfillmentBlockMessage
        : !quoteView.payEnabled
          ? (quoteView.message ?? "Getting delivery price")
          : repriceFailed
            ? "Couldn't re-check today's prices — retry above"
            : !pricesVerified
              ? "Re-checking live menu prices"
              : storeNotLinked
                ? failure?.message
                : outletClosed
                  ? failure?.message
                  : payBlocked
                    ? "We are confirming your payment — please do not pay again"
                    : !isOnline
                      ? "Back online to place your order"
                      : totalsFailed
                        ? "Couldn't compute your bill — retry above"
                        : totals === null
                          ? "The bill is still being computed"
                          : undefined;

  return (
    <AppShell
      title="Secure Checkout"
      backTo="/checkout"
      showTabs={false}
      showTopBar
      contentClassName="pb-[calc(140px+env(safe-area-inset-bottom,0px))]"
      bottomSlot={
        <div className="fixed inset-x-0 bottom-0 z-30 border-t border-divider bg-surface/95 pb-[env(safe-area-inset-bottom,0px)] backdrop-blur shadow-lg">
          <div className="mx-auto flex max-w-[560px] md:max-w-[560px] max-md:max-w-full items-center justify-between gap-4 px-4 py-4">
            <div className="flex flex-col">
              <span className="text-[10px] uppercase tracking-wider text-text-secondary font-bold">
                To Pay
              </span>
              <PayableLiveTotal
                label="To Pay"
                display={billVerified && quoteView.showTotal ? formatINR(finalPayable) : "—"}
                className="type-title-large font-black text-text tabular-nums"
              />
              {!pricesVerified && !repriceFailed && (
                <span className="type-caption text-text-secondary">
                  Re-checking live menu prices…
                </span>
              )}
            </div>
            <AppButton
              size="lg"
              className={`flex-1 max-w-[280px] h-12 rounded-xl text-base font-bold shadow-md shadow-primary/20 active:scale-[0.98] transition-transform${payCtaBlocked ? " opacity-40" : ""}`}
              onClick={() => {
                if (payCtaBlocked) return;
                void startPayment();
              }}
              loading={busy && !payCtaBlocked}
              disabled={busy && !payCtaBlocked}
              aria-disabled={payCtaBlocked || undefined}
              aria-describedby={payBlockReason ? "payment-pay-block-reason" : undefined}
              title={payBlockReason}
              iconLeft={
                (method === "online" || resume) &&
                !payBlocked &&
                (!billVerified || finalPayable !== 0) ? (
                  <Lock className="h-4 w-4" />
                ) : undefined
              }
            >
              {!fulfillmentSupported
                ? "Choose fulfillment"
                : !quoteView.payEnabled
                  ? quoteView.storeNotLinked
                    ? "Ordering unavailable"
                    : quoteView.status === "idle" || quoteView.status === "loading"
                      ? isDelivery
                        ? "Getting delivery price"
                        : "Getting your order price"
                      : isDelivery
                        ? "Delivery unavailable"
                        : "Price unavailable"
                  : storeNotLinked
                    ? "Ordering unavailable"
                    : outletClosed
                      ? "Outlet is closed"
                      : onlineRequired
                        ? "Pay Online"
                        : payBlocked
                          ? "Payment under review"
                          : status === "failed" || status === "cancelled"
                            ? resume
                              ? "Retry payment"
                              : "Retry checkout"
                            : !resume && billVerified && finalPayable === 0
                              ? "Place Zero-Due Order"
                              : method === "online" || resume || isDelivery
                                ? "Pay Online"
                                : "Place Order"}
            </AppButton>
            {payBlockReason ? (
              <span id="payment-pay-block-reason" className="sr-only">
                {payBlockReason}
              </span>
            ) : null}
          </div>
        </div>
      }
    >
      <div className="mx-auto max-w-[560px] space-y-5 px-4 py-4">
        {!fulfillmentSupported && (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-large)] border border-warning/40 bg-warning/10 p-4 type-body-medium text-warning-text"
          >
            <span>{fulfillmentBlockMessage}</span>
            <button
              type="button"
              onClick={() => void navigate({ to: "/checkout" })}
              className="inline-flex min-h-11 shrink-0 items-center rounded-full bg-warning/20 px-4 type-button-sm transition-colors hover:bg-warning/30"
            >
              Review Checkout
            </button>
          </div>
        )}
        {/* Step 1: Payment Method Selection. A resumed order already chose
            online payment on the server, so offering "cash" here would mint a
            second order — the method is fixed to online for that screen. */}
        <section aria-labelledby="payment-section-title" className="space-y-3">
          <div className="flex flex-col gap-1">
            <Text
              variant="titleLarge"
              id="payment-section-title"
              className="font-bold tracking-tight"
            >
              How would you like to pay?
            </Text>
            <Text variant="bodyMedium" tone="secondary">
              {resume
                ? "This order is unpaid. Finish it online — the amount below is what your order costs."
                : "Select a secure business payment option below."}
            </Text>
          </div>
          {resume ? (
            <div className="flex items-center gap-3 rounded-2xl border border-primary bg-primary/5 p-4 ring-1 ring-primary/30">
              <div className="grid h-12 w-12 shrink-0 place-items-center rounded-xl bg-primary text-white">
                <CreditCard className="h-6 w-6" aria-hidden />
              </div>
              <div className="min-w-0 flex-1">
                <Text
                  variant="titleMedium"
                  className="font-semibold leading-snug text-primary-text"
                >
                  Pay Online
                </Text>
                <Text variant="bodyMedium" tone="secondary" className="mt-1 leading-relaxed">
                  Fast &amp; secure payment via UPI, Cards, NetBanking or Wallets
                </Text>
              </div>
            </div>
          ) : (
            <PaymentMethodList
              value={method}
              onChange={(next) => {
                cashRetirementBlocked.current = false;
                setMethod(next);
                // Switching to online IS the remedy for a delivery-cash refusal.
                // Leaving the old failure in place would keep the panel saying
                // "nothing charged" and the CTA disabled at the same time.
                if (next === "online" && failure?.code === COURIER_COD_DISABLED) {
                  setFailure(null);
                  setStatus("idle");
                }
              }}
              disabled={busy}
              cashEligibility={codAvailability}
            />
          )}
        </section>

        {/* Secure badge — Razorpay-specific copy, so it belongs only on the
            online path. A cash order never touches the gateway, and telling a
            counter customer their cash payment is "secured by Razorpay" is
            simply false. A resumed order is fixed to online payment. */}
        {(method === "online" || resume) && <SecurePaymentBadge keyId={order?.keyId} />}

        {/* R8: live quote state. PAY is disabled until the server quotes this
            order; an unavailable address offers takeaway instead. */}
        {quoteView.message && !quoteView.payEnabled && (
          <div
            role="status"
            aria-live="polite"
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-warning/40 bg-warning/10 p-4"
          >
            <Text variant="bodyMedium" className="font-bold">
              {quoteView.message}
            </Text>
            <span className="flex items-center gap-2">
              {quoteView.canRetry && (
                <AppButton size="sm" onClick={() => void refreshQuote()}>
                  Retry
                </AppButton>
              )}
              {isDelivery && quoteView.takeawaySelectable && (
                <AppButton
                  size="sm"
                  variant="outlined"
                  onClick={() => void navigate({ to: "/checkout" })}
                >
                  Switch to Takeaway
                </AppButton>
              )}
            </span>
          </div>
        )}

        {/* Step 2: Checkout Summary Card with High Visual Hierarchy */}
        <section
          aria-labelledby="summary-section-title"
          className="rounded-2xl border border-divider bg-surface shadow-sm overflow-hidden"
        >
          <div className="border-b border-divider bg-bg-secondary/40 px-5 py-4">
            <Text
              variant="titleMedium"
              id="summary-section-title"
              className="font-bold tracking-tight"
            >
              Checkout Summary
            </Text>
          </div>

          <div className="divide-y divide-divider px-5">
            {/* Store details */}
            <div className="py-4 flex items-start gap-3">
              <Store className="h-5 w-5 text-text-secondary mt-0.5 shrink-0" aria-hidden />
              <div className="min-w-0 flex-1">
                <Text variant="caption" tone="secondary" className="block">
                  Fulfillment Store
                </Text>
                <Text variant="titleMedium" className="font-semibold truncate">
                  {billingStore?.name ?? "Store not selected"}
                </Text>
                <div className="mt-1 flex flex-wrap items-center gap-2">
                  <Text variant="caption" tone="secondary">
                    {billingStore?.area}
                  </Text>
                  {eta && (
                    <span className="inline-flex items-center gap-1 text-text-secondary">
                      <Clock className="h-3 w-3" aria-hidden />
                      <Text variant="caption" tone="secondary">
                        ~{eta} mins
                      </Text>
                    </span>
                  )}
                  <AppBadge tone="neutral" className="capitalize">
                    {billingFulfillment === "dinein" ? "Dine-in" : billingFulfillment}
                  </AppBadge>
                </div>
              </div>
            </div>

            {/* Address SNAPSHOT */}
            {isDelivery && billingAddress && (
              <div className="py-4 flex items-start gap-3">
                <MapPin className="h-5 w-5 text-text-secondary mt-0.5 shrink-0" aria-hidden />
                <div className="min-w-0 flex-1">
                  <Text variant="caption" tone="secondary" className="block">
                    Delivery Address
                  </Text>
                  <Text variant="bodyMedium" className="font-semibold text-text capitalize">
                    {billingAddress.label === "other"
                      ? (billingAddress.customLabel ?? "Other")
                      : billingAddress.label}
                  </Text>
                  <p className="text-sm text-text-secondary mt-1">
                    {billingAddress.contactName} ({billingAddress.contactPhone})
                  </p>
                  <p className="text-xs text-text-secondary mt-0.5 leading-normal">
                    {[
                      billingAddress.line1,
                      billingAddress.line2,
                      billingAddress.landmark ? `Near ${billingAddress.landmark}` : null,
                      `${billingAddress.city} - ${billingAddress.pincode}`,
                    ]
                      .filter(Boolean)
                      .join(", ")}
                  </p>
                </div>
              </div>
            )}

            {/* Fulfillment Instructions or notes */}
            {instructions && (
              <div className="py-4 flex items-start gap-3">
                <Notebook className="h-5 w-5 text-text-secondary mt-0.5 shrink-0" aria-hidden />
                <div className="min-w-0 flex-1">
                  <Text variant="caption" tone="secondary" className="block">
                    {isDelivery ? "Delivery Instructions" : "Pickup/Dine-in Notes"}
                  </Text>
                  <Text variant="bodyMedium" className="italic text-text mt-1">
                    "{instructions}"
                  </Text>
                </div>
              </div>
            )}

            {/* Cart Items List — the order's own lines when resuming. */}
            <div className="py-4">
              <div className="mb-2 flex items-center justify-between">
                <Text variant="titleMedium" className="font-bold">
                  Order Summary ({billingItemCount} {billingItemCount === 1 ? "item" : "items"})
                </Text>
                {resume ? (
                  <span className="type-label-large text-text-secondary">From this order</span>
                ) : (
                  <Link to="/cart" className="type-label-large text-primary hover:underline">
                    Edit Cart
                  </Link>
                )}
              </div>
              <ReviewItemsList lines={billingLines} />
            </div>

            {/* Applied Promos */}
            {billingPromo && totals && totals.promoDiscount > 0 && (
              <div className="py-3.5 flex items-center justify-between bg-emerald-500/5 -mx-5 px-5">
                <div className="flex items-center gap-2 text-emerald-600 dark:text-emerald-400">
                  <Tag className="h-4 w-4 shrink-0" aria-hidden />
                  <Text variant="bodyMedium" className="font-bold">
                    Code: {billingPromo.code}
                  </Text>
                </div>
                <Text
                  variant="bodyMedium"
                  className="font-bold text-emerald-600 dark:text-emerald-400"
                >
                  -{formatINR(totals.promoDiscount)} Off
                </Text>
              </div>
            )}

            {/* Selected payment type readout */}
            <div className="py-3 flex items-center justify-between">
              <Text variant="bodyMedium" tone="secondary">
                Selected Payment Type
              </Text>
              <div className="flex items-center gap-1.5 text-text font-semibold text-sm">
                {method === "online" || resume ? (
                  <>
                    <CreditCard className="h-4 w-4 text-orange-500" aria-hidden />
                    <span>Pay Online</span>
                  </>
                ) : (
                  <>
                    <Coins className="h-4 w-4 text-emerald-500" aria-hidden />
                    <span>{selectedCashLabel}</span>
                  </>
                )}
              </div>
            </div>

            {/* Prices Breakdown */}
            {totals && (
              <div className="py-4 bg-bg-secondary/20 -mx-5 px-5">
                <dl className="space-y-2">
                  <SummaryRow label="Subtotal" value={totals.subtotal} />
                  {totals.promoDiscount > 0 && (
                    <SummaryRow
                      label="Promo Discount"
                      value={-totals.promoDiscount}
                      tone="success"
                    />
                  )}
                  {totals.deliveryFee > 0 && (
                    <SummaryRow label="Delivery Charges" value={totals.deliveryFee} />
                  )}
                  {totals.packingFee > 0 && (
                    <SummaryRow label="Store Packing Charges" value={totals.packingFee} />
                  )}
                  {/* Exclusive: GST is ADDED on the discounted food and the
                      packaging fee (already in `taxes`). Legacy: the prices
                      carried GST, so the row is informational only and the
                      stored inclusive Grand Total is printed as-is. */}
                  {gstIsExclusive ? (
                    <SummaryRow label={GST_RATE_LABEL} value={totals.taxes} />
                  ) : (
                    <SummaryRow label={GST_INCLUDED_LABEL} value={totals.taxes} />
                  )}
                  {acceptedDelta !== 0 && (
                    <SummaryRow
                      label="Price update"
                      value={acceptedDelta}
                      tone={acceptedDelta < 0 ? "success" : undefined}
                    />
                  )}

                  <div className="mt-3 flex items-center justify-between border-t border-divider pt-3">
                    <Text variant="titleLarge" className="font-extrabold text-text">
                      Grand Total
                    </Text>
                    <Text variant="titleLarge" className="font-extrabold text-primary tabular-nums">
                      {formatINR(grandTotal)}
                    </Text>
                  </div>
                </dl>
              </div>
            )}
          </div>
        </section>

        {/* Totals failed (M4): say why PAY is unavailable and offer a retry —
            never a silent dead button priced against an unknown bill. */}
        {totalsFailed && (
          <div
            role="alert"
            aria-live="assertive"
            className="flex items-center justify-between gap-3 rounded-xl border border-error/40 bg-error/5 p-4"
          >
            <Text variant="bodyMedium" tone="error">
              Couldn&apos;t compute your bill. Check your connection and retry.
            </Text>
            <AppButton
              size="sm"
              onClick={() => void loadTotals()}
              iconLeft={<RefreshCcw className="h-3.5 w-3.5" aria-hidden />}
            >
              Retry
            </AppButton>
          </div>
        )}

        {preflightIssue && (
          <div role="alert" className="rounded-xl border border-warning/40 bg-warning/10 p-4">
            <Text variant="bodyMedium" tone="error">
              {preflightIssue}
            </Text>
          </div>
        )}

        {/* The cart's persisted prices are estimates until the live menu
            confirms them (audit 2026-12-01 §1). A failed re-check pauses
            payment rather than charging a figure nobody verified. */}
        {repriceFailed && (
          <div
            role="alert"
            aria-live="assertive"
            className="flex items-center justify-between gap-3 rounded-xl border border-error/40 bg-error/5 p-4"
          >
            <Text variant="bodyMedium" tone="error">
              Couldn&apos;t re-check today&apos;s prices. Payment is paused so you never pay an
              outdated total.
            </Text>
            <AppButton
              size="sm"
              onClick={() => setRepriceAttempt((attempt) => attempt + 1)}
              iconLeft={<RefreshCcw className="h-3.5 w-3.5" aria-hidden />}
            >
              Retry
            </AppButton>
          </div>
        )}

        {import.meta.env.DEV && method === "online" && !hasLiveRazorpayKey && (
          <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-4">
            <Text variant="bodyMedium" className="font-bold">
              Demo payments: no live Razorpay key is configured, so online payment will simulate and
              then fail verification — no money moves. Use cash, or configure keys.
            </Text>
          </div>
        )}

        <AnimatePresence>
          {!recoveryReason && (status === "failed" || status === "cancelled") && (
            <motion.div
              initial={{ opacity: 0, y: 15 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 15 }}
              transition={{ duration: 0.2 }}
            >
              <FailurePanel
                status={status}
                message={failure?.message ?? "Something went wrong."}
                retryable={failure?.retryable ?? true}
                code={failure?.code}
                paymentId={failure?.paymentId}
                onRetry={() => void retry()}
                onBackToCheckout={() => void navigate({ to: "/checkout" })}
                onCancel={() => void cancelAttempt()}
                onContactSupport={() =>
                  void navigate({
                    to: "/support",
                    search: {
                      topic: "payment",
                      paymentId: failure?.paymentId,
                      message: failure?.message,
                    },
                  })
                }
                onStartFresh={() => {
                  // Corrupt durable checkout record: discard it explicitly, clear
                  // the failure and send the customer to a fresh checkout.
                  orderRepository.discardUnreadablePendingCheckout();
                  setFailure(null);
                  void navigate({ to: "/checkout" });
                }}
              />
            </motion.div>
          )}
        </AnimatePresence>

        {/* Post-gateway recovery (A08 B9): payment id + do-not-pay-again +
            support and existing-order actions, instead of the generic
            Razorpay spinner. No Retry/Pay action can start a new payment. */}
        {recoveryReason && status !== "success" && (
          <PaymentRecoveryPanel
            reason={recoveryReason}
            paymentId={failure?.paymentId ?? recoveredPaymentId ?? null}
            orderId={order?.orderId ?? storeInternalOrderId ?? storeGatewayOrderId ?? null}
            onCheckPaymentStatus={requestRecoveryRecheck}
            checkingPaymentStatus={recheckInFlight}
            onContactSupport={() =>
              void navigate({
                to: "/support",
                search: {
                  topic: "payment",
                  paymentId: failure?.paymentId ?? recoveredPaymentId ?? undefined,
                  message: failure?.message ?? undefined,
                },
              })
            }
            onCheckOrders={() => void navigate({ to: "/orders" })}
          />
        )}

        {status === "waiting" && !recoveryReason && (
          <div
            role="status"
            aria-live="polite"
            className="flex items-center gap-4 rounded-xl border border-primary/30 bg-primary/5 p-4 animate-pulse"
          >
            <Spinner />
            <div>
              <Text variant="titleMedium" className="font-bold">
                {method === "cash" ? "Processing order..." : "Waiting for payment"}
              </Text>
              <Text variant="caption" tone="secondary">
                {method === "cash"
                  ? "We are preparing your receipt. Please do not close this screen."
                  : "Complete the checkout inside the Razorpay secure pop-up. Don't close this screen."}
              </Text>
            </div>
          </div>
        )}
        <div className="h-28" aria-hidden="true" />
      </div>

      {/* Abandonment Recovery Bottom Sheet */}
      <RazorpayModalHandler
        isAbandonmentOpen={abandonmentOpen}
        canRetryPayment={abandonmentUncapturedProven}
        onCloseAbandonment={() => setAbandonmentOpen(false)}
        onRetryPayment={() => void retry()}
        onChangePaymentMethod={() => {
          setAbandonmentOpen(false);
          void navigate({ to: "/checkout" });
        }}
        onViewOrderHistory={() => {
          setAbandonmentOpen(false);
          void navigate({ to: "/orders" });
        }}
        onContactSupport={() =>
          void navigate({
            to: "/support",
            search: {
              topic: "payment",
              paymentId: failure?.paymentId,
              message: failure?.message,
            },
          })
        }
      />
      <ConfirmDialog
        open={repricePrompt !== null}
        onOpenChange={(open) => {
          if (!open) {
            // Declining the server's new total: nothing was accepted, so no
            // paise is recorded and no retry is fired (M5).
            if (quoteRepricePrompt.current) acceptedCashTotalPaise.current = null;
            quoteRepricePrompt.current = false;
            setRepricePrompt(null);
          }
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
            const { attemptId, paise, scope } = repricePrompt.cash;
            setRepricePrompt(null);
            quoteRepricePrompt.current = false;
            // Continue is bound to the submission that earned this prompt.
            // A newer cart/note or a session advance while it was open must
            // not replay the cash order onto newer state.
            if (!scope || !isCompletionScopeValid(scope)) {
              const message =
                "Your checkout changed while the updated total was open. Review your basket before continuing.";
              setFailure({ code: "ATTEMPT_CHANGED", message, retryable: false });
              setStatus("failed");
              return;
            }
            // Accepted: this server paise is now the single displayed total
            // (the breakdown shows the delta against the old lines).
            acceptedServerAmount.current = paise / 100;
            setAcceptedServerTotal(paise / 100);
            if (repricePrompt.freshTotals) setTotals(repricePrompt.freshTotals);
            payInFlight.current = true;
            setStatus("waiting");
            void finishCash({ attemptId, acceptedTotalPaise: paise })
              .catch(() => {
                setStatus("failed");
                setFailure({
                  code: "ORDER_SYNC_PENDING",
                  message: "Retry loading your order.",
                  retryable: true,
                });
              })
              .finally(() => {
                payInFlight.current = false;
              });
            return;
          }
          const serverOrder = pendingGatewayOrder.current;
          if (!serverOrder) {
            // Only a quote-refusal prompt may re-create. A normal reprice
            // prompt whose order was already consumed must do nothing (CUS-07:
            // a second tap can never open a second checkout).
            if (!quoteRepricePrompt.current) {
              setRepricePrompt(null);
              return;
            }
            // R8 409 recovery: no gateway order exists yet. Accept the
            // re-quoted total and start a fresh create against the new quote
            // (the repository reuses the same internal order id).
            quoteRepricePrompt.current = false;
            // Only now, on acceptance, does the held fresh bill replace the
            // old one — so the restarted Pay sees one consistent total.
            if (repricePrompt.freshTotals) {
              setTotals(repricePrompt.freshTotals);
              setTotalsFailed(false);
            }
            acceptedServerAmount.current = repricePrompt.authoritative;
            // M5: this is the exact server paise the cash re-confirm accepted.
            acceptedCashTotalPaise.current = Math.round(repricePrompt.authoritative * 100);
            setAcceptedServerTotal(repricePrompt.authoritative);
            setRepricePrompt(null);
            payInFlight.current = false;
            setStatus("idle");
            void startPayment();
            return;
          }
          // Nothing created ⇒ nothing to open: never charge an amount the
          // server never quoted.
          if (payInFlight.current) return;
          // Accept this exact server total, then CONTINUE with the order that
          // already exists (CUS-09): the internal `orders/{id}` document and
          // this Razorpay order. No place-order re-run, no second write.
          acceptedServerAmount.current = repricePrompt.authoritative;
          setAcceptedServerTotal(repricePrompt.authoritative);
          pendingGatewayOrder.current = null; // consumed: one open per order
          setRepricePrompt(null);
          // R5-B3: acceptance is a new submission; bind the gateway to the
          // identity at this instant so its callbacks/catch are not stale.
          boundSubmission.current = { scope: captureCompletionScope(), accountOnly: !!resume };
          payInFlight.current = true;
          setPreflightIssue(null);
          setFailure(null);
          void openGatewayForOrder(serverOrder);
        }}
      />
    </AppShell>
  );
}

function SummaryRow({ label, value, tone }: { label: string; value: number; tone?: "success" }) {
  return (
    <div className="flex items-center justify-between text-sm">
      <dt className="text-text-secondary">{label}</dt>
      <dd
        className={
          "font-medium tabular-nums " +
          (tone === "success" ? "text-success font-semibold" : "text-text")
        }
      >
        {value < 0 ? `- ${formatINR(-value)}` : formatINR(value)}
      </dd>
    </div>
  );
}

function FailurePanel({
  status,
  message,
  retryable,
  code,
  paymentId,
  onRetry,
  onBackToCheckout,
  onCancel,
  onContactSupport,
  onStartFresh,
}: {
  status: string;
  message: string;
  retryable: boolean;
  code?: string;
  paymentId?: string;
  onRetry: () => void;
  onBackToCheckout: () => void;
  onCancel: () => void;
  onContactSupport: () => void;
  /** Only offered for an unreadable durable checkout record (see caller). */
  onStartFresh?: () => void;
}) {
  // A corrupt durable checkout record makes every Retry fail the same way; the
  // only honest recovery is to discard it and start a fresh checkout.
  const storageDeadEnd =
    code === "CASH_STORAGE_UNAVAILABLE" || code === "ONLINE_DRAFT_STORAGE_UNAVAILABLE";
  const content = describePaymentFailure({ status, message, retryable, code });
  return (
    <div role="alert" className="rounded-xl border border-error/40 bg-error/5 p-4 shadow-sm">
      <div className="flex items-start gap-3">
        <ShieldAlert className="mt-0.5 h-5 w-5 text-error shrink-0" aria-hidden />
        <div className="min-w-0 flex-1">
          <Text variant="titleMedium" className="font-bold text-error">
            {content.title}
          </Text>
          <Text variant="bodyMedium" tone="secondary" className="mt-1 leading-normal">
            {content.body}{" "}
            {!retryable && paymentId && (
              <>
                Payment ID{" "}
                <span className="font-mono font-bold text-text-primary">{paymentId}</span>
              </>
            )}
          </Text>
          <div className="mt-3 flex flex-wrap gap-2">
            {content.showRetry ? (
              <AppButton
                size="sm"
                onClick={onRetry}
                iconLeft={<RotateCcw className="h-3.5 w-3.5" aria-hidden />}
              >
                Retry
              </AppButton>
            ) : (
              <AppButton size="sm" onClick={onContactSupport}>
                Contact support
              </AppButton>
            )}
            {storageDeadEnd && onStartFresh && (
              <AppButton
                size="sm"
                variant="outlined"
                onClick={onStartFresh}
                iconLeft={<RefreshCw className="h-3.5 w-3.5" aria-hidden />}
              >
                Start fresh checkout
              </AppButton>
            )}
            <AppButton
              size="sm"
              variant="outlined"
              onClick={onBackToCheckout}
              iconLeft={<ArrowLeft className="h-3.5 w-3.5" aria-hidden />}
            >
              Checkout
            </AppButton>
            <AppButton
              size="sm"
              variant="ghost"
              className="text-xs text-text-secondary"
              onClick={onCancel}
            >
              Cancel order
            </AppButton>
          </div>
        </div>
      </div>
    </div>
  );
}

function PaymentSkeleton() {
  return (
    <AppShell title="Payment" backTo="/checkout" showTabs={false} showTopBar>
      <div className="mx-auto max-w-[560px] space-y-3 px-4 py-4">
        <Skeleton className="h-24 w-full rounded-2xl" />
        <Skeleton className="h-40 w-full rounded-2xl" />
        <Skeleton className="h-48 w-full rounded-2xl" />
        <Skeleton className="h-16 w-full rounded-2xl" />
      </div>
    </AppShell>
  );
}
