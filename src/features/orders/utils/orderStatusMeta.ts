/**
 * Lightweight status-meta normalizer shared by order data-boundary code.
 * Kept separate from `paymentState.ts` so a boot closure that only needs to
 * normalize a legacy status does not pull the payment-state module with it.
 */
import type { Order, OrderStatusMeta } from "../models";
import { resolveStatus } from "./orderStatusEngine";

/**
 * The status meta a surface may safely dereference: a meta object is kept
 * (missing fields filled from the status catalog), a flat string is resolved
 * through it, and an absent status reads the honest unknown meta
 * ("Update in progress") instead of inventing kitchen progress.
 */
export function resolveOrderStatus(order: Order | null): OrderStatusMeta {
  const raw = order?.status as Partial<OrderStatusMeta> | string | null | undefined;
  if (raw && typeof raw === "object") {
    const code = typeof raw.code === "string" ? raw.code.trim() : "";
    const base = resolveStatus(code || "UNKNOWN");
    return {
      code: code || base.code,
      label: typeof raw.label === "string" && raw.label.trim() ? raw.label : base.label,
      kind: typeof raw.kind === "string" && raw.kind ? raw.kind : base.kind,
      terminal: typeof raw.terminal === "boolean" ? raw.terminal : base.terminal,
    };
  }
  return resolveStatus((typeof raw === "string" && raw.trim().toUpperCase()) || "UNKNOWN");
}
