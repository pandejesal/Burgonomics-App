import * as React from "react";
import { Receipt, Sparkles } from "lucide-react";
import { formatINR } from "@/core/utils/format";
import { cn } from "@/lib/utils";
import {
  GST_ADDED_AT_CHECKOUT_LABEL,
  GST_RATE_LABEL,
  gstSplitLabel,
} from "@/shared/pricing/gstDisclosure";
import type { Fulfillment } from "@/features/stores/models/Store";

export interface BillBreakdownProps {
  subtotal: number;
  discountAmount?: number;
  deliveryFee?: number;
  /**
   * False on the cart: the courier fare is only known at checkout, so the row
   * reads "Calculated at checkout" instead of inventing ₹40 / FREE (R8).
   */
  deliveryFeeKnown?: boolean;
  /**
   * False on the cart: the outlet's packaging charge is only known at
   * checkout, so the row reads "Calculated at checkout" instead of a number
   * (P2: the client holds no packaging value).
   */
  packagingKnown?: boolean;
  packagingFee?: number;
  gstAmount?: number;
  /**
   * The payable amount, computed ONCE by `cartBillView` (the single source of
   * the bill equation). This component only prints it: it must never subtract
   * a term of its own (a second equation here once disagreed with the sticky
   * bar, and retired loyalty coins were still being deducted).
   */
  toPay: number;
  fulfillment?: Fulfillment;
  className?: string;
}

/**
 * BillBreakdown — PRESENTATIONAL ONLY. Renders exactly the numbers the
 * caller passes (which come from the canonical pricing engine via
 * cartRepository.calculateTotals and cartBillView). It never recomputes the
 * payable: a second schedule here once showed FREE over ₹349 while the footer
 * charged ₹40, and a duplicated equation also kept subtracting retired loyalty
 * coins. There is no static delivery fee anywhere (R8) — when
 * `deliveryFeeKnown` is false the row says so.
 */
export function BillBreakdown({
  subtotal,
  discountAmount = 0,
  deliveryFee = 0,
  deliveryFeeKnown = true,
  packagingKnown = true,
  packagingFee = 0,
  gstAmount = 0,
  toPay,
  fulfillment = "delivery",
  className,
}: BillBreakdownProps) {
  const isDelivery = fulfillment === "delivery";
  const isDineIn = fulfillment === "dinein";

  // Display-only mirroring of caller-provided values: dine-in never shows
  // packaging, non-delivery never shows a delivery fee. An unknown fee adds
  // nothing to the total and never prints a number.
  const actualPackagingFee = isDineIn || !packagingKnown ? 0 : packagingFee;
  const actualDeliveryFee = isDelivery && deliveryFeeKnown ? deliveryFee : 0;

  // GST is passed post-discount from the engine — never recompute here.
  // Menu prices exclude GST, so this is ADDED at checkout (it already
  // includes GST on the packaging fee when packaging is known).
  const calculatedGST = gstAmount;
  // Split in paise so the two halves always add back to the displayed GST.
  const gstPaise = Math.round(calculatedGST * 100);
  const cgstPaise = Math.round(gstPaise / 2);
  const sgstPaise = gstPaise - cgstPaise;

  // Total Savings — the coupon only. Loyalty redemption is retired (owner
  // decision 2026-11-20), so no coin term exists to add here.
  const totalSavings = discountAmount;

  // "To Pay" is computed by cartBillView and handed in as `toPay`. This
  // component deliberately does not re-derive it: the equation lives in one
  // place, so the sticky bar and the bill cannot disagree.
  //
  // Owner decision 2026-11-25 (#1): the delivery tip is HIDDEN at launch. No
  // tip row and no tip in "To Pay" — the gateway never charges one either.
  const toPayAmount = Math.max(0, toPay);

  return (
    <div className={cn("space-y-4 border-t border-divider py-5", className)}>
      <div className="flex flex-col gap-1 border-b border-divider pb-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-2">
          <Receipt className="h-5 w-5 shrink-0 text-primary dark:text-primary-text" aria-hidden />
          <h4 className="type-title-medium text-text-primary">Bill Details</h4>
        </div>
        <span className="type-caption text-text-secondary">{GST_ADDED_AT_CHECKOUT_LABEL}</span>
      </div>

      <div className="space-y-2.5 type-caption">
        <div className="flex items-start justify-between gap-3 text-text-primary">
          <span className="min-w-0">Item Total</span>
          <span className="type-price shrink-0 whitespace-nowrap text-right">
            {formatINR(subtotal)}
          </span>
        </div>

        {discountAmount > 0 && (
          <div className="flex items-start justify-between gap-3 text-success">
            <span className="flex min-w-0 items-center gap-1 font-medium">
              <Sparkles className="h-4 w-4 shrink-0 text-accent" aria-hidden />
              <span>Coupon Discount</span>
            </span>
            <span className="type-price shrink-0 whitespace-nowrap text-right">
              - {formatINR(discountAmount)}
            </span>
          </div>
        )}

        {/* Loyalty redemption is not part of the launch (owner decision
            2026-11-20): the "Loyalty Points Redeemed" row was removed with the
            rest of the programme. No coin/tier/points line renders anywhere. */}

        <div className="flex items-start justify-between gap-3 text-text-secondary">
          <div className="min-w-0">
            <span className="block">{GST_RATE_LABEL}</span>
            {/* W5-R1-F6: the CGST/SGST split used to live in a `title` on a
                span — a hover-only tooltip no touch or keyboard customer can
                reach. It is real bill information, so it is rendered as text.
                The packaging clause appears ONLY when the packaging fee is
                known: an unknown fee carries no GST claim either. */}
            <span data-testid="gst-split" className="block type-caption text-text-secondary">
              {gstSplitLabel(formatINR(cgstPaise / 100), formatINR(sgstPaise / 100))}
              {packagingKnown && actualPackagingFee > 0 ? " · includes GST on packaging" : ""}
            </span>
          </div>
          <span className="type-price shrink-0 whitespace-nowrap text-right">
            {formatINR(calculatedGST)}
          </span>
        </div>

        {/* Packaging charge — P2: server-decided, unknown on the cart. */}
        {!isDineIn && (
          <div className="flex items-start justify-between gap-3 text-text-secondary">
            <span className="min-w-0">Packaging</span>
            <span className="type-price shrink-0 whitespace-nowrap text-right">
              {packagingKnown ? (
                formatINR(actualPackagingFee)
              ) : (
                <span className="type-caption font-medium">Calculated at checkout</span>
              )}
            </span>
          </div>
        )}

        {/* Delivery Fee — R8: unknown until the server quotes it. */}
        {isDelivery && (
          <div className="flex items-start justify-between gap-3 text-text-secondary">
            <span className="min-w-0">Delivery Fee</span>
            <span className="type-price shrink-0 whitespace-nowrap text-right">
              {deliveryFeeKnown ? (
                formatINR(actualDeliveryFee)
              ) : (
                <span className="type-caption font-medium">Calculated at checkout</span>
              )}
            </span>
          </div>
        )}

        {totalSavings > 0 && (
          <div className="flex items-start justify-between gap-3 rounded-[var(--radius-medium)] border border-primary/30 bg-primary/10 px-3 py-2.5 text-primary-text">
            <span className="min-w-0 font-semibold">Your Total Savings</span>
            <span className="type-price shrink-0 whitespace-nowrap text-right">
              {formatINR(totalSavings)}
            </span>
          </div>
        )}

        <div className="flex items-center justify-between gap-3 border-t border-divider pt-3">
          <span className="type-title-medium text-text-primary">To Pay</span>
          <span className="type-price whitespace-nowrap text-right text-lg text-text-primary sm:text-xl">
            {formatINR(toPayAmount)}
          </span>
        </div>
      </div>
    </div>
  );
}

export default BillBreakdown;
