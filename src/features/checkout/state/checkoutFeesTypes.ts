/**
 * Checkout fees state (R8).
 *
 * The delivery fee comes from the courier quote endpoint (`POST /checkout/fees`)
 * and packaging comes from the same response. There is NO static delivery fee
 * anywhere on the client: not ₹35, not ₹40, no free-delivery threshold.
 *
 * The state machine exists so stale responses can never overwrite newer ones:
 * every request takes a monotonically increasing sequence number and a context
 * key (store + branch + fulfillment + drop pins). A response is applied ONLY
 * when it still matches both. Changing the address while a quote is in flight
 * therefore cannot show the old address's fare.
 */
import type { PricingFulfillment } from "@/shared/pricing/pricingEngine";

export type CheckoutOrderType = PricingFulfillment;

/**
 * Counter cash (2026-11-20): each BRANCH decides whether it is offered and up
 * to what order value. Owner decision 2026-11-26 supersedes that for delivery:
 * delivery is Razorpay-only, so the older branch answer is ignored there.
 */
export interface CashOnDeliveryQuote {
  enabled: boolean;
  /** `null` = the branch set no ceiling. */
  maxOrderValuePaise: number | null;
}

export interface CheckoutFeesReady {
  status: "ready";
  orderType: CheckoutOrderType;
  /** Server-authoritative packaging fee for this order (₹). */
  packagingFee: number;
  /** Courier-quoted delivery fee (₹). Always 0 off-delivery. */
  deliveryFee: number;
  /** True when the gross cart food value met the free-delivery threshold. */
  freeDeliveryApplied?: boolean;
  /** The threshold used, in paise. */
  freeDeliveryThresholdPaise?: number;
  /** Courier quote the brand absorbs on a free-delivery order, in paise. */
  deliverySubsidyPaise?: number;
  /** Quote id the server binds to the payment order. Null off-delivery. */
  deliveryQuoteId: string | null;
  provider: string | null;
  /** Epoch ms after which the quote is refused by the server. Null off-delivery. */
  expiresAt: number | null;
  /**
   * Branch's cash-on-delivery switch + ceiling. Optional because a persisted
   * or older state may not carry it. A missing block is NOT an implicit yes:
   * cash stays refused until the server explicitly answers
   * `enabled: true` (2026-11-30 fail-closed decision).
   */
  cashOnDelivery?: CashOnDeliveryQuote;
  /**
   * The exact store this ready quote was priced for. Recorded at quote time
   * so order creation can bind itself to THIS quote's context instead of
   * resolving a branch independently (see `branchIdForQuotedFees`).
   */
  storeId?: string | null;
  /**
   * The exact branch this ready quote was priced with: a branch id, or `null`
   * when the quote was issued branchless (the server resolved it by storeId).
   * Absent on quotes minted before this binding existed — those are unbound.
   */
  branchId?: string | null;
  /**
   * The exact drop-off pin (6-decimal rounded, same as CheckoutFeesContext)
   * this delivery quote was priced for. A fare/quoteId for one drop must never
   * unlock payment for another drop while a re-quote is in flight.
   */
  dropLat?: number | null;
  dropLng?: number | null;
}

export interface CheckoutFeesUnserviceable {
  status: "unserviceable";
  packagingFee: number;
  reason: string | null;
  message: string;
  /** Store this unserviceable quote belongs to, preventing cross-store packaging leaks. */
  storeId?: string | null;
}

export type CheckoutFeesState =
  | { status: "idle" }
  | { status: "loading" }
  | CheckoutFeesReady
  | CheckoutFeesUnserviceable
  /** `code` is the server refusal (e.g. STORE_NOT_LINKED) when one was parsed. */
  | { status: "error"; code: string | null };

export const INITIAL_CHECKOUT_FEES: CheckoutFeesState = { status: "idle" };

/** Everything a quote depends on. Any change invalidates the previous quote. */
export interface CheckoutFeesContext {
  storeId: string | null;
  branchId: string | null;
  orderType: CheckoutOrderType;
  dropLat: number | null;
  dropLng: number | null;
  /** Gross cart food value in paise; changes the free-delivery display. */
  cartSubtotalPaise: number | null;
}

export function buildCheckoutFeesContext(input: {
  storeId?: string | null;
  branchId?: string | null;
  orderType: CheckoutOrderType;
  dropLat?: number | null;
  dropLng?: number | null;
  cartSubtotalPaise?: number | null;
}): CheckoutFeesContext {
  const coord = (v: number | null | undefined): number | null =>
    typeof v === "number" && Number.isFinite(v) ? Math.round(v * 1e6) / 1e6 : null;
  const paise = (v: number | null | undefined): number | null =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : null;
  return {
    storeId: input.storeId ?? null,
    branchId: input.branchId ?? null,
    orderType: input.orderType,
    dropLat: coord(input.dropLat),
    dropLng: coord(input.dropLng),
    cartSubtotalPaise: paise(input.cartSubtotalPaise),
  };
}

/** Stable identity of one quote request (used to detect stale responses). */
export function checkoutFeesKey(ctx: CheckoutFeesContext): string {
  return [
    ctx.storeId ?? "",
    ctx.branchId ?? "",
    ctx.orderType,
    ctx.dropLat ?? "",
    ctx.dropLng ?? "",
    ctx.cartSubtotalPaise ?? "",
  ].join("|");
}

/** True once the server will refuse this quote as expired. */
export function isCheckoutFeesExpired(state: CheckoutFeesState, now: number = Date.now()): boolean {
  if (state.status !== "ready" || state.expiresAt === null) return false;
  return now >= state.expiresAt;
}

/**
 * A quote may back a payment only when it is ready, belongs to this order type
 * and has not expired. Delivery additionally requires a quote id and pins.
 */
export function isCheckoutFeesUsable(state: CheckoutFeesState, now: number = Date.now()): boolean {
  if (state.status !== "ready") return false;
  if (isCheckoutFeesExpired(state, now)) return false;
  if (state.orderType === "delivery") {
    return (
      typeof state.deliveryQuoteId === "string" &&
      state.deliveryQuoteId.length > 0 &&
      typeof state.expiresAt === "number"
    );
  }
  return true;
}

/**
 * The branch a READY quote was priced with, for binding order creation to
 * that exact quote (chosen over blocking place-order until checkout-config
 * settles): the fee quote is issued as soon as any context is known, and the
 * order must then carry the QUOTE's branch — never a branch resolved
 * independently a moment later, which could differ from the priced context.
 *
 * Returns:
 * - the quoted `branchId` (possibly `null` = priced branchless) when a ready
 *   quote recorded this exact `storeId` — the caller must use it as-is and
 *   must NOT resolve a different branch;
 * - `undefined` when there is no bound ready quote (idle/loading/error, a
 *   quote for another store, or a pre-binding quote) — only then may the
 *   caller resolve the branch from checkout-config itself.
 */
export function branchIdForQuotedFees(
  state: CheckoutFeesState,
  storeId: string,
): string | null | undefined {
  if (state.status !== "ready") return undefined;
  if (!state.storeId || state.storeId !== storeId) return undefined;
  return state.branchId ?? null;
}

/** The hook re-quotes proactively this many ms after expiry. */
export const QUOTE_REFRESH_GRACE_MS = 500;

/** Re-quote window for a ready quote (null = no timer needed). */
export function nextRequoteDelay(
  state: CheckoutFeesState,
  now: number = Date.now(),
): number | null {
  if (state.status !== "ready" || state.expiresAt === null) return null;
  return Math.max(0, state.expiresAt - now) + QUOTE_REFRESH_GRACE_MS;
}

/** Codes the payment endpoint answers when the quote is missing or stale. */
export const DELIVERY_QUOTE_REQUIRED = "DELIVERY_QUOTE_REQUIRED";
export const DELIVERY_QUOTE_EXPIRED = "DELIVERY_QUOTE_EXPIRED";

export function isDeliveryQuoteRefusal(code: string | null | undefined): boolean {
  return code === DELIVERY_QUOTE_REQUIRED || code === DELIVERY_QUOTE_EXPIRED;
}

/**
 * The default until the server has explicitly confirmed cod. It is DISABLED:
 * a quote that does not carry the branch's answer must never open cash as a
 * side effect of a missing field (2026-11-30 fail-closed decision).
 */
export const DEFAULT_CASH_ON_DELIVERY: CashOnDeliveryQuote = {
  enabled: false,
  maxOrderValuePaise: null,
};

/** Shown while the quote has not told us whether cash is offered. */
export const CASH_ON_DELIVERY_UNCONFIRMED_REASON =
  "COD availability has not been confirmed — refresh the delivery quote.";

/** Delivery is Razorpay-only; the sentence is shown on every disabled cash option. */
export const DELIVERY_ONLINE_ONLY_REASON =
  "Delivery is paid online only. Please pay online with Razorpay.";

/**
 * Cash is a counter lane that exists for takeaway and dine-in only. A missing or
 * unrecognised fulfillment mode is not permission to collect cash at a door.
 */
export const CASH_ON_DELIVERY_UNKNOWN_MODE_REASON =
  "Cash on delivery is only available for takeaway and dine-in orders. Please pay online.";

/** The bill is unknown, so a branch ceiling cannot be checked against it. */
export const CASH_ON_DELIVERY_TOTAL_UNKNOWN_REASON =
  "The order total is not available yet, so cash on delivery cannot be confirmed. Please pay online.";

/**
 * Whether the cash option may be CHOSEN for this bill.
 *
 * Fail-closed (2026-11-30): cash requires a READY quote AND the server's
 * explicit `cashOnDelivery.enabled === true` AND a bill within the branch
 * ceiling. A quote that is idle/loading/errored/unserviceable, or a ready
 * quote that does not carry the field, is NOT permission to collect cash —
 * both answer `allowed: false` with a reason.
 *
 * Delivery is refused unconditionally — even while the quote is unknown, and
 * even when a restored quote still carries the retired branch flag. Any
 * fulfillment other than exactly `takeaway`/`dinein` is refused the same way.
 * When the branch set a finite ceiling and the bill is null/NaN, the ceiling
 * cannot be verified, so cash is refused instead of skipping the check.
 */
export function cashOnDeliveryAvailability(
  state: CheckoutFeesState,
  totalPaise: number | null,
  fulfillment: CheckoutOrderType | null,
): { allowed: boolean; reason: string | null } {
  if (fulfillment === "delivery") return { allowed: false, reason: DELIVERY_ONLINE_ONLY_REASON };
  // An unknown/null mode must not fall through the delivery guard into "allowed".
  if (fulfillment !== "takeaway" && fulfillment !== "dinein") {
    return { allowed: false, reason: CASH_ON_DELIVERY_UNKNOWN_MODE_REASON };
  }
  if (state.status !== "ready") {
    return { allowed: false, reason: CASH_ON_DELIVERY_UNCONFIRMED_REASON };
  }
  const cod = state.cashOnDelivery;
  if (!cod) {
    return { allowed: false, reason: CASH_ON_DELIVERY_UNCONFIRMED_REASON };
  }
  if (cod.enabled !== true) {
    return {
      allowed: false,
      reason: "Cash on delivery is not available at this outlet. Please pay online.",
    };
  }
  const cap = cod.maxOrderValuePaise;
  const hasFiniteCap = typeof cap === "number" && Number.isFinite(cap);
  if (hasFiniteCap) {
    // A capped branch with an unknown bill cannot be cleared: skipping the
    // ceiling check let an unbounded order through on a null total.
    if (typeof totalPaise !== "number" || !Number.isFinite(totalPaise)) {
      return { allowed: false, reason: CASH_ON_DELIVERY_TOTAL_UNKNOWN_REASON };
    }
    if (totalPaise > cap) {
      return {
        allowed: false,
        reason: `Cash on delivery is available up to ₹${Math.floor(cap / 100)} for one order. Please pay online for this order.`,
      };
    }
  }
  return { allowed: true, reason: null };
}
