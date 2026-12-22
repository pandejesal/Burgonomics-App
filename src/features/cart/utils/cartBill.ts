/**
 * The cart's bill composition — ONE decision for what the cart may print and
 * what "To Pay" may include.
 *
 * Rule: whatever is hidden from the rows must be absent from "To Pay" too.
 *  - A ready, matching checkout quote makes the packaging/delivery fees KNOWN:
 *    the rows print the server's figures and `taxes` (food GST + packaging GST)
 *    is added in full, so the total equals the engine `grandTotal`.
 *  - Without a usable quote the fees stay "Calculated at checkout" (hidden),
 *    so only the FOOD GST may be added — packaging GST must never be charged
 *    behind a hidden packaging row.
 *
 * GST is exclusive: menu prices carry no GST, and the added GST includes 5% on
 * the packaging fee once that fee is known (`totals.taxes`).
 */
import type { CartTotals, Fulfillment } from "@/features/cart/models";
import type { CheckoutFeesState } from "@/features/checkout/state/checkoutFeesTypes";
import { isCheckoutFeesUsable } from "@/features/checkout/state/checkoutFeesTypes";
import { addedGst, asPricingFulfillment } from "@/shared/pricing/pricingEngine";
import { round2 } from "@/core/utils/format";

export interface CartBillView {
  packagingFee: number;
  packagingKnown: boolean;
  deliveryFee: number;
  deliveryFeeKnown: boolean;
  /** The GST ADDED at checkout that "To Pay" must include. */
  gstAmount: number;
  toPay: number;
}

export function cartBillView(input: {
  totals: CartTotals | null;
  /** The checkout quote store; absent on legacy/partial states = no quote. */
  checkoutFees: CheckoutFeesState | null | undefined;
  fulfillment: Fulfillment | null | undefined;
  subtotal: number;
  /** Coupon/promo discount, already capped to the basket by the caller. */
  discountAmount: number;
  /** Item-level discount the pricing engine subtracts from the taxable food. */
  itemDiscount?: number;
  /** The current cart/store id; when present a quote from another store is ignored. */
  storeId?: string | null;
  now?: number;
}): CartBillView {
  const { totals, checkoutFees, fulfillment, subtotal, discountAmount } = input;
  const itemDiscount = Math.max(0, Number(input.itemDiscount) || 0);
  const now = input.now ?? Date.now();
  const orderType = fulfillment ? asPricingFulfillment(fulfillment) : null;
  const currentStoreId =
    typeof input.storeId === "string" && input.storeId.trim() ? input.storeId.trim() : null;
  const quoted =
    totals !== null &&
    orderType !== null &&
    !!checkoutFees &&
    checkoutFees.status === "ready" &&
    checkoutFees.orderType === orderType &&
    (!checkoutFees.storeId || currentStoreId === null || checkoutFees.storeId === currentStoreId) &&
    isCheckoutFeesUsable(checkoutFees, now);

  if (quoted && totals !== null && orderType !== null) {
    // Dine-in never shows a packaging row (BillBreakdown hides it), so packaging
    // stays unknown there and its GST may not be added either.
    const packagingKnown = orderType !== "dinein";
    const deliveryFeeKnown = orderType === "delivery";
    const packagingFee = packagingKnown ? Math.max(0, Number(totals.packingFee) || 0) : 0;
    const deliveryFee = deliveryFeeKnown ? Math.max(0, Number(totals.deliveryFee) || 0) : 0;
    const gstAmount = packagingKnown
      ? Math.max(0, Number(totals.taxes) || 0)
      : Math.max(0, Number(totals.foodGst ?? totals.taxes) || 0);
    const toPay = round2(
      Math.max(
        0,
        subtotal - itemDiscount - discountAmount + packagingFee + deliveryFee + gstAmount,
      ),
    );
    return { packagingFee, packagingKnown, deliveryFee, deliveryFeeKnown, gstAmount, toPay };
  }

  // No usable quote: both fee rows read "Calculated at checkout" and contribute
  // nothing — including their GST. Only the GST added on the discounted FOOD is
  // payable here; the engine's `grandTotal` (which may carry a packaging GST) is
  // deliberately NOT used while packaging is unknown.
  const gstAmount = totals
    ? Math.max(0, Number(totals.foodGst ?? totals.taxes) || 0)
    : addedGst(Math.max(0, subtotal - itemDiscount - discountAmount));
  const toPay = round2(Math.max(0, subtotal - itemDiscount - discountAmount + gstAmount));
  return {
    packagingFee: 0,
    packagingKnown: false,
    deliveryFee: 0,
    deliveryFeeKnown: false,
    gstAmount,
    toPay,
  };
}
