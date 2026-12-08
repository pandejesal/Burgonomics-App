import * as React from "react";
import { ConfirmDialog } from "@/shared/components/common/ConfirmDialog";
import { COUNTER_UPI_RETURN_PENDING_COPY } from "@/features/orders/utils/refundCopy";

/**
 * Single copy source for every customer-facing order-cancel confirmation.
 * Money-adjacent copy lives here exactly once — routes render it, never
 * `window.confirm()` (which is blocking, unlabelled and untestable).
 */
export const CANCEL_UNPAID_ORDER_COPY = {
  title: "Cancel this unpaid order?",
  description:
    "This order has not been paid, so the kitchen has not received it. Cancelling removes it from your orders.",
  confirmLabel: "Cancel order",
  cancelLabel: "Keep order",
} as const;

export const CANCEL_PAID_ORDER_COPY = {
  title: "Cancel this order?",
  description: "Your payment will be refunded once the store confirms the cancellation.",
  confirmLabel: "Cancel order",
  cancelLabel: "Keep order",
} as const;

/** Counter UPI is returned at the counter — there is no gateway refund. */
export const CANCEL_COUNTER_UPI_ORDER_COPY = {
  title: "Cancel this order?",
  description: COUNTER_UPI_RETURN_PENDING_COPY,
  confirmLabel: "Cancel order",
  cancelLabel: "Keep order",
} as const;

interface CancelOrderDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
  /** Paid-online orders promise a store-confirmed refund; unpaid orders do not. */
  paid?: boolean;
  /** Server-stamped counter-UPI payment: the store returns it at the counter. */
  counterUpi?: boolean;
}

/**
 * Accessible cancel confirmation built on the shared ConfirmDialog
 * (Radix dialog: role=dialog with labelled title/description, focus trap,
 * Escape cancels). Destructive: the confirm action is styled as danger.
 */
export function CancelOrderDialog({
  open,
  onOpenChange,
  onConfirm,
  paid,
  counterUpi,
}: CancelOrderDialogProps) {
  const copy = counterUpi
    ? CANCEL_COUNTER_UPI_ORDER_COPY
    : paid === true
      ? CANCEL_PAID_ORDER_COPY
      : CANCEL_UNPAID_ORDER_COPY;
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={copy.title}
      description={copy.description}
      confirmLabel={copy.confirmLabel}
      cancelLabel={copy.cancelLabel}
      destructive
      onConfirm={onConfirm}
    />
  );
}

export default CancelOrderDialog;
