export const formatINR = (value: number): string =>
  new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    // Exact paise everywhere: the gateway charges paise, so bills, payment
    // sheets, and invoices must show paise (₹199.99, never ₹200).
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value);

export const pluralize = (count: number, singular: string, plural = `${singular}s`) =>
  count === 1 ? singular : plural;

/**
 * Money rounding to 2 decimals — the ONE implementation.
 *
 * `Number.EPSILON` absorbs the binary representation error of values like
 * 1.005 (`1.005 * 100 === 100.49999999999999`), so paise land on the amount a
 * customer was quoted. Pricing, receipts, delivery quotes and the cart all
 * round through this function; six hand-rolled copies previously disagreed on
 * whether the epsilon was applied.
 */
export const round2 = (value: number): number =>
  Math.round((value + Number.EPSILON) * 100) / 100;
