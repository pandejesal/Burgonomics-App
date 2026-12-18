import { AppBadge } from "@/shared/components/common/AppBadge";
import type { OrderStatusMeta } from "@/features/orders/models";

interface Props {
  /**
   * Optional on purpose: legacy/malformed order documents can lack a status,
   * and a badge is a display surface, not a place to crash. Callers should
   * still normalize at their boundary (`resolveOrderStatus`); this keeps a
   * raw `order.status` from throwing into the error boundary.
   */
  status?: OrderStatusMeta | null;
  className?: string;
}

/**
 * OrderStatusBadge — repository-driven. The badge's tone is picked from
 * the semantic `kind`, not from the code string, so unknown future
 * codes still render cleanly.
 */
export function OrderStatusBadge({ status, className }: Props) {
  const kind = status?.kind;
  const tone =
    kind === "completed"
      ? "success"
      : kind === "cancelled" || kind === "failed"
        ? "error"
        : kind === "in_progress"
          ? "primary"
          : kind === "upcoming"
            ? "warning"
            : "neutral";
  return (
    <AppBadge tone={tone} className={className}>
      {status?.label ?? "Update in progress"}
    </AppBadge>
  );
}
