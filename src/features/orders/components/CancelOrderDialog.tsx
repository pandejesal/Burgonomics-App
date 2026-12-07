import * as React from "react";
import { ConfirmDialog } from "@/shared/components/common/ConfirmDialog";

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
  description:
    "Your payment will be refunded once the store confirms the cancellation.",
  confirmLabel: "Cancel order",
  cancelLabel: "Keep order",
} as const;

interface CancelOrderDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
  /** Paid-online orders promise a store-confirmed refund; unpaid orders do not. */
  paid?: boolean;
}

/**
 * Accessible cancel confirmation built on the shared ConfirmDialog
 * (Radix dialog: role=dialog with labelled title/description, focus trap,
 * Escape cancels). Destructive: the confirm action is styled as danger.
 */
export function CancelOrderDialog({ open, onOpenChange, onConfirm, paid }: CancelOrderDialogProps) {
  const copy = paid === true ? CANCEL_PAID_ORDER_COPY : CANCEL_UNPAID_ORDER_COPY;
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
