import { useMemo, useCallback } from "react";
import { useCartStore } from "@/features/cart/state/cartStore";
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
   * the server offer/quote, so this is never populated by this hook.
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
        serverQuote.message ??
        serverQuote.savingsLabel ??
        "This coupon can't be used right now.",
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

export function useCouponValidation() {
  const lines = useCartStore((s) => s.lines);
  const promo = useCartStore((s) => s.promo);

  const subtotal = useMemo(() => {
    return lines.reduce((sum, l) => sum + l.unitPrice * l.quantity, 0);
  }, [lines]);

  const checkCoupon = useCallback(
    (offer: Offer, quote?: ServerCouponQuote | null): CouponValidationResult => {
      // A promo already in the cart is a server quote that was applied to
      // this exact basket; prefer it over re-deriving anything locally.
      const matchingPromo =
        promo && (promo.offerId === offer.id || (!!offer.code && promo.code === offer.code))
          ? promo
          : null;
      return validateAndCalculateCoupon(
        offer,
        subtotal,
        lines,
        quote ??
          (matchingPromo
            ? {
                valid: true,
                discount: matchingPromo.discount,
                message: matchingPromo.savingsLabel ?? matchingPromo.description,
              }
            : undefined),
      );
    },
    [subtotal, lines, promo],
  );

  return {
    subtotal,
    cartLinesCount: lines.length,
    appliedPromo: promo,
    checkCoupon,
  };
}
