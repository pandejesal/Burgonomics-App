/**
 * One source for every customer-facing GST label and rate.
 *
 * Owner decision (2026-12-16): menu prices are GST-exclusive and 5% is added at
 * checkout. The RATE lives in `pricingEngine` (`GST_RATE`, with `CGST_RATE` /
 * `SGST_RATE` halves); the LABELS derived from it live here so no bill, receipt,
 * invoice or checkout summary can drift to a hand-typed "GST (5%)" while the
 * engine computes something else. Never retype these strings on a screen.
 */
import { CGST_RATE, GST_RATE, SGST_RATE } from "./pricingEngine";

/** Rate in percentage points as customers read it (0.05 -> 5, 0.025 -> 2.5). */
function percentPoints(rate: number): number {
  return Number((rate * 100).toFixed(2));
}

/** Total GST percentage shown to customers (5). */
export const GST_RATE_PERCENT = percentPoints(GST_RATE);
/** CGST percentage shown to customers (2.5). */
export const CGST_RATE_PERCENT = percentPoints(CGST_RATE);
/** SGST percentage shown to customers (2.5). */
export const SGST_RATE_PERCENT = percentPoints(SGST_RATE);

/** Additive GST row label on an exclusive bill/receipt: "GST (5%)". */
export const GST_RATE_LABEL = `GST (${GST_RATE_PERCENT}%)`;
/** Informational row label for legacy GST-inclusive orders: "Incl. GST (5%)". */
export const GST_INCLUDED_LABEL = `Incl. GST (${GST_RATE_PERCENT}%)`;
/** CGST/SGST split as perceivable bill text: "2.5% CGST (₹x) + 2.5% SGST (₹y)". */
export const gstSplitLabel = (cgstAmount: string, sgstAmount: string): string =>
  `${CGST_RATE_PERCENT}% CGST (${cgstAmount}) + ${SGST_RATE_PERCENT}% SGST (${sgstAmount})`;
/** Bill header qualifier: "GST added at checkout (5%)". */
export const GST_ADDED_AT_CHECKOUT_LABEL = `GST added at checkout (${GST_RATE_PERCENT}%)`;
/** Receipt/invoice tax note for an exclusive order. */
export const GST_ADDED_AT_CHECKOUT_NOTE = `GST (${GST_RATE_PERCENT}%) is added at checkout, including on the packaging fee.`;

export const GST_EXCLUSIVE_PRICE_NOTE = `Prices exclude GST — ${GST_RATE_PERCENT}% is added at checkout`;
