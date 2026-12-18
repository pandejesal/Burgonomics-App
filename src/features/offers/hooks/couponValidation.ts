/**
 * Server-quote coupon eligibility for the coupon surfaces.
 *
 * W8-R1-F7: this module used to also export `useCouponValidation()` — a React
 * hook with no consumer anywhere in the app (the only references were in a
 * `describe.skip` suite). It was removed; the pure function and the
 * `CouponCard` that calls it are the whole live surface. The file was renamed
 * from `useCouponValidation.ts` so the name no longer promises a hook.
 */
import type { CartLine } from "@/features/cart/models";
import type { Offer } from "../models";

export interface CouponValidationResult {
  isValid: boolean;
  /** Server-quoted discount only. `0` until the server quotes/applies the coupon. */
  discountAmount: number;
  errorMessage?: string;
  /**
   * Retained for backward compatibility with existing consumers. Client-side
   * progress toward a minimum is no longer computed: eligibility comes from
   * the server offer/quote, so this is never populated here.
   */
  progressToUnlock?: {
    shortfall: number;
    required: number;
    current: number;
    percentage: number;
  };
}

/** Shape of a server coupon quote (`POST /coupons/quote`) or an applied promo. */
export interface ServerCouponQuote {
  valid?: boolean;
  discount?: number;
  message?: string;
  /** Server-quoted savings line, e.g. an applied promo's `savingsLabel`. */
  savingsLabel?: string;
}

const STATUS_MESSAGES: Partial<Record<Offer["status"], string>> = {
  upcoming: "This offer isn't available yet.",
  expired: "This offer has expired.",
  exhausted: "This offer is no longer available.",
  ineligible: "This offer isn't available for your cart.",
};

/**
 * Eligibility comes from the server, never from client arithmetic:
 * a supplied server quote wins; otherwise the offer's own server-set
 * `status` decides. No discount is calculated here — flat/percent/BOGO
 * amounts (and any code-string inference) are the server's job, applied
 * via `cartRepository.applyPromo`. Until a quote exists, `discountAmount`
 * is `0` and the actual Apply call surfaces the server's verdict.
 *
 * The legacy `cartSubtotal`/`cartLines` parameters are kept so existing
 * positional callers keep compiling; they are deliberately not used to
 * gate eligibility. A quote object may also be passed as the second
 * argument by newer callers.
 */
export function validateAndCalculateCoupon(
  offer: Offer,
  cartSubtotal: number | ServerCouponQuote = 0,
  cartLines: CartLine[] = [],
  quote?: ServerCouponQuote | null,
): CouponValidationResult {
  void cartLines;
  const serverQuote =
    quote ?? (cartSubtotal !== null && typeof cartSubtotal === "object" ? cartSubtotal : null);

  if (serverQuote) {
    const isValid = serverQuote.valid ?? (serverQuote.discount ?? 0) > 0;
    if (isValid) {
      return { isValid: true, discountAmount: serverQuote.discount ?? 0 };
    }
    return {
      isValid: false,
      discountAmount: 0,
      errorMessage:
        serverQuote.message ?? serverQuote.savingsLabel ?? "This coupon can't be used right now.",
    };
  }

  if (offer.status && offer.status !== "active") {
    return {
      isValid: false,
      discountAmount: 0,
      errorMessage: STATUS_MESSAGES[offer.status] ?? "This offer isn't available.",
    };
  }

  return { isValid: true, discountAmount: 0 };
}
