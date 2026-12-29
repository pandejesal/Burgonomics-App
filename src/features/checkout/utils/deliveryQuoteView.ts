/**
 * Delivery-quote view model (R8) — the customer-facing contract for fee states,
 * shared by the checkout and payment screens so the two can never disagree.
 *
 * Copy is fixed here (never provider text):
 *  - loading: "Getting delivery price"
 *  - unserviceable: "Delivery isn't available to this address"
 *  - error/503: the same sentence plus a retry action
 *
 * PAY is enabled only when the server has quoted this order type. A delivery
 * quote never enables payment for a different fulfillment, and takeaway stays
 * selectable whenever delivery is unavailable.
 */
import type { PricingFulfillment } from "@/shared/pricing/pricingEngine";
import { STORE_NOT_LINKED, STORE_CLOSED } from "@/features/payments/utils/paymentFailure";
import { STORE_NOT_LINKED_MESSAGE } from "@/features/checkout/services/deliveryQuoteService";
import {
  isCheckoutFeesUsable,
  type CheckoutFeesState,
} from "@/features/checkout/state/checkoutFeesTypes";

export const GETTING_DELIVERY_PRICE = "Getting delivery price";
export const GETTING_ORDER_PRICE = "Getting your order price";
export const DELIVERY_UNAVAILABLE_COPY = "Delivery isn't available to this address";
export const DELIVERY_ADDRESS_REQUIRED_COPY = "Add a delivery address to see the delivery fee";
export const FEES_UNAVAILABLE_COPY = "We couldn't load your order price. Please try again.";
/**
 * F2 (staging 2026-11-21, Test 9): the outlet is closed right now. Fixed copy —
 * the server's own sentence is what the customer reads, and this is the
 * fallback when the screen only has the code.
 */
export const STORE_CLOSED_COPY =
  "This outlet is closed right now, so online orders can't be placed. Please try again during opening hours.";

export interface DeliveryQuoteView {
  status: "idle" | "loading" | "ready" | "unserviceable" | "error";
  /** True only when the server has quoted the CURRENT order type and it is fresh. */
  payEnabled: boolean;
  /** True when a live delivery fee may be displayed. */
  showDeliveryFee: boolean;
  /** True when every bill figure on screen is server-quoted and final. */
  showTotal: boolean;
  /**
   * True when the shown total excludes packaging the server has not priced
   * yet (non-delivery only). The screen says so instead of presenting the
   * figure as final.
   */
  packagingPending?: boolean;
  deliveryFee: number | null;
  /** Server packaging figure, when known. */
  packagingFee: number | null;
  deliveryQuoteId: string | null;
  expiresAt: number | null;
  /** Banner copy for non-ready states. */
  message: string | null;
  canRetry: boolean;
  /**
   * True when the server refused the quote because the outlet is not linked to
   * a partner branch — no retry can ever succeed, and the payment screen shows
   * the same sentence ("This outlet isn't taking online orders yet.").
   */
  storeNotLinked?: boolean;
  /**
   * F2: true when the server refused because the outlet is CLOSED right now.
   * No retry and no takeaway escape: the shop has to reopen first.
   */
  storeClosed?: boolean;
  /** Takeaway must remain reachable whenever delivery cannot be quoted. */
  takeawaySelectable: boolean;
}

/** F2: the view's "this outlet is closed" flag, for screens that branch on it. */
export function isClosedStoreView(view: DeliveryQuoteView): boolean {
  return view.storeClosed === true;
}

/**
 * True when a READY quote was priced for the store/branch the caller is about
 * to pay for. New quotes record storeId/branchId; a recorded mismatch is
 * another context (store switch / resumed order narrowing) and must not unlock
 * PAY or hand its deliveryQuoteId to payment. A pre-binding quote with no
 * recorded storeId has no conflict to prove and remains usable; a quote that
 * recorded a foreign store is refused.
 *
 * Branch: compared only when BOTH sides state one -- a branchless quote is
 * priced by the server from the store, and order creation reuses the quote's
 * branch (branchIdForQuotedFees), so it stays consistent.
 */
/**
 * ~11m at the equator: absorbs sub-metre GPS rounding jitter without letting a
 * different address's pin pass as the quoted one.
 */
const DROP_PIN_TOLERANCE_DEG = 0.0001;

const isFiniteCoord = (v: number | null | undefined): v is number =>
  typeof v === "number" && Number.isFinite(v);

function quoteMatchesContext(
  state: CheckoutFeesState,
  storeId: string | null | undefined,
  branchId: string | null | undefined,
  dropLat?: number | null,
  dropLng?: number | null,
): boolean {
  if (state.status !== "ready") return false;
  if (storeId != null && state.storeId != null && state.storeId !== storeId) return false;
  if (branchId != null && state.branchId != null && state.branchId !== branchId) {
    return false;
  }
  // Drop pin binds a courier fare and its deliveryQuoteId to ONE delivery
  // address. Every quote minted by quoteCheckoutFees records dropLat/dropLng;
  // useCheckoutFees supplies the live context pin. When both sides state a
  // pin, a mismatch (e.g. an address switch before the re-quote lands) proves
  // the fare belongs to another drop and must not unlock PAY. Like pre-binding
  // storeId/branchId above, a pin-less pre-binding quote records no conflict
  // (and checkoutFees is never persisted across sessions).
  if (
    state.orderType === "delivery" &&
    isFiniteCoord(dropLat) &&
    isFiniteCoord(dropLng) &&
    isFiniteCoord(state.dropLat) &&
    isFiniteCoord(state.dropLng)
  ) {
    if (
      Math.abs(state.dropLat - dropLat) > DROP_PIN_TOLERANCE_DEG ||
      Math.abs(state.dropLng - dropLng) > DROP_PIN_TOLERANCE_DEG
    ) {
      return false;
    }
  }
  return true;
}

export function deliveryQuoteView(input: {
  state: CheckoutFeesState;
  fulfillment: PricingFulfillment | string | null | undefined;
  hasAddress: boolean;
  /**
   * The exact store the order is being paid for, when known. New quotes record
   * the store they were priced for (checkoutQuote binds it), so a quote from a
   * DIFFERENT outlet is never this order's price: using it would bind another
   * store's courier fare and `deliveryQuoteId` to this payment. A pre-binding
   * quote with no recorded store has no conflict to prove and stays usable.
   */
  storeId?: string | null;
  /**
   * The exact branch for that store, when known. A quote priced for another
   * branch of the same store is stale too; both sides must state a branch for
   * the comparison to run (a branchless quote is resolved by the server).
   */
  branchId?: string | null;
  /**
   * Current drop pin for this delivery context (useCheckoutFees supplies it).
   * Supplying it binds a delivery fare to this exact drop pin.
   */
  dropLat?: number | null;
  dropLng?: number | null;
  now?: number;
}): DeliveryQuoteView {
  const now = input.now ?? Date.now();
  const isDelivery = input.fulfillment === "delivery";
  const state = input.state;
  const storeNotLinked = state.status === "error" && state.code === STORE_NOT_LINKED;
  // F2: the outlet is closed. Same "no retry" shape as an unlinked outlet, but
  // it also closes the takeaway escape — a closed kitchen cooks nothing.
  const storeClosed = state.status === "error" && state.code === STORE_CLOSED;

  if (!isDelivery) {
    // CUS-18: non-delivery needs no courier, so a packaging quote that has not
    // landed yet (or failed) must never blind the whole bill. The item total
    // and the GST added on it are already known and are shown; only packaging is
    // still unpriced, and Pay stays disabled until the server prices it. The
    // screen labels that pending packaging so the figure is never read as the
    // final amount.
    //
    // D3: a `ready` quote counts only for the mode it was quoted for. A DELIVERY
    // quote still in the store after the customer switched to takeaway/dine-in
    // is not this order's price — its courier fare and packaging belong to a
    // different order type, so it must not unlock PAY nor be displayed.
    const quoteIsForThisMode =
      state.status === "ready" &&
      state.orderType === input.fulfillment &&
      quoteMatchesContext(state, input.storeId, input.branchId);
    const packagingPending = !quoteIsForThisMode;
    const quoteFailed = state.status === "error";
    return {
      status: quoteIsForThisMode ? "ready" : state.status === "ready" ? "loading" : state.status,
      payEnabled: quoteIsForThisMode,
      showDeliveryFee: false,
      showTotal: true,
      packagingPending,
      deliveryFee: 0,
      packagingFee: quoteIsForThisMode ? state.packagingFee : null,
      deliveryQuoteId: null,
      expiresAt: null,
      message: !quoteFailed
        ? packagingPending
          ? GETTING_ORDER_PRICE
          : null
        : storeClosed
          ? STORE_CLOSED_COPY
          : storeNotLinked
            ? STORE_NOT_LINKED_MESSAGE
            : FEES_UNAVAILABLE_COPY,
      canRetry: quoteFailed && !storeNotLinked && !storeClosed,
      ...(storeNotLinked ? { storeNotLinked } : {}),
      ...(storeClosed ? { storeClosed } : {}),
      takeawaySelectable: false,
    };
  }

  const takeawaySelectable = !storeClosed;

  if (!input.hasAddress) {
    return {
      status: "idle",
      payEnabled: false,
      showDeliveryFee: false,
      showTotal: false,
      deliveryFee: null,
      packagingFee: null,
      deliveryQuoteId: null,
      expiresAt: null,
      message: DELIVERY_ADDRESS_REQUIRED_COPY,
      canRetry: false,
      takeawaySelectable,
    };
  }

  if (state.status === "idle" || state.status === "loading") {
    return {
      status: state.status,
      payEnabled: false,
      showDeliveryFee: false,
      showTotal: false,
      deliveryFee: null,
      packagingFee: null,
      deliveryQuoteId: null,
      expiresAt: null,
      message: GETTING_DELIVERY_PRICE,
      canRetry: false,
      takeawaySelectable,
    };
  }

  if (state.status === "unserviceable") {
    return {
      status: "unserviceable",
      payEnabled: false,
      showDeliveryFee: false,
      showTotal: false,
      deliveryFee: null,
      packagingFee: state.packagingFee,
      deliveryQuoteId: null,
      expiresAt: null,
      message: DELIVERY_UNAVAILABLE_COPY,
      // The address, not the connection, is the problem: retrying the same
      // address cannot help. Takeaway stays available.
      canRetry: false,
      takeawaySelectable,
    };
  }

  if (state.status === "error") {
    return {
      status: "error",
      payEnabled: false,
      showDeliveryFee: false,
      showTotal: false,
      deliveryFee: null,
      packagingFee: null,
      deliveryQuoteId: null,
      expiresAt: null,
      message: storeClosed
        ? STORE_CLOSED_COPY
        : storeNotLinked
          ? STORE_NOT_LINKED_MESSAGE
          : DELIVERY_UNAVAILABLE_COPY,
      canRetry: !storeNotLinked && !storeClosed,
      storeNotLinked,
      ...(storeClosed ? { storeClosed } : {}),
      takeawaySelectable: storeNotLinked || storeClosed ? false : takeawaySelectable,
    };
  }

  // ready
  // D3: a quote quoted for ANOTHER mode is not a delivery quote. Enabling PAY
  // off the back of a takeaway/dine-in `ready` state would charge a courier
  // fare the server never quoted for this drop, so an off-mode quote is treated
  // exactly like "not priced yet" — loading, non-payable, takeaway reachable.
  const quoteIsForDelivery =
    state.status === "ready" &&
    state.orderType === "delivery" &&
    quoteMatchesContext(state, input.storeId, input.branchId, input.dropLat, input.dropLng);
  if (!quoteIsForDelivery || !isCheckoutFeesUsable(state, now)) {
    return {
      status: "loading",
      payEnabled: false,
      showDeliveryFee: false,
      showTotal: false,
      deliveryFee: null,
      packagingFee: state.packagingFee,
      deliveryQuoteId: null,
      expiresAt: state.expiresAt,
      message: GETTING_DELIVERY_PRICE,
      canRetry: false,
      takeawaySelectable,
    };
  }

  return {
    status: "ready",
    payEnabled: true,
    showDeliveryFee: true,
    showTotal: true,
    deliveryFee: state.deliveryFee,
    packagingFee: state.packagingFee,
    deliveryQuoteId: state.deliveryQuoteId,
    expiresAt: state.expiresAt,
    message: null,
    canRetry: false,
    takeawaySelectable,
  };
}
