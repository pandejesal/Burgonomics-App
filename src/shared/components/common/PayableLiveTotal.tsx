interface PayableLiveTotalProps {
  /** Context label announced to AT, e.g. "To Pay" (rendered visually-hidden). */
  label: string;
  /** Formatted payable figure, or "—" while the bill is unknown. */
  display: string;
  className?: string;
}

/**
 * PayableLiveTotal — the single polite live region per money screen.
 *
 * The figure changes on quantity/coupon/quote while the quantity itself is
 * announced elsewhere, so the region carries only the total (visually-hidden
 * label + figure) to avoid double-speaking the quantity.
 */
export function PayableLiveTotal({ label, display, className }: PayableLiveTotalProps) {
  return (
    <p role="status" aria-live="polite" aria-atomic="true" className={className}>
      <span className="sr-only">{label}: </span>
      {display}
    </p>
  );
}
