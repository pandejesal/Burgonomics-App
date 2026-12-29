/**
 * Shared server payment-recheck orchestration for interrupted/dismissed or
 * bridge-stalled draft payments. Used by BOTH `checkout.tsx` and `payment.tsx`
 * so one code path decides what is proven.
 *
 * Money-safety invariants:
 *
 * 1. Only an INTERNAL Firestore order id is ever sent to the server recheck
 *    endpoint — never a Razorpay `order_*` gateway id and never null. Without
 *    an internal id we skip the HTTP recheck and keep the guard.
 * 2. A strict uncached Firestore read runs FIRST. If the server order document
 *    already proves paid (`isServerPaidRecoveryOrder` without a reconciliation
 *    marker) or already proves non-capture (`isServerOrderProvenUncaptured`),
 *    that answer stands immediately without an extra HTTP round-trip.
 * 3. Otherwise the server's live gateway recheck (`POST /payments/recheckPayment`)
 *    is consulted:
 *      - `uncaptured` is NEVER trusted on the HTTP body alone: the server also
 *        stamps `payment.status: "failed"` on the order, so we do a SECOND strict
 *        uncached Firestore read and release only if `isServerOrderProvenUncaptured`
 *        holds on that fresh document.
 *      - `paid` refreshes the order strictly and returns kind `"paid"` — callers
 *        must still run their server-validated finalize/paid-recovery path and
 *        keep the guard if finalization fails.
 *      - `pending`, non-2xx, timeout, thrown error or partial mock returns kind
 *        `"pending"`: callers KEEP the do-not-pay guard and recovery panel.
 *
 * This helper performs reads ONLY: it never clears storage/store flags, never
 * marks orders failed and never navigates. Callers apply the verdict under their
 * own account/scope fences.
 */
import { orderRepository } from "@/features/orders";
import {
  paymentsService,
  type PaymentRecheckStatus,
} from "@/features/payments/services/paymentsService";
import type { ApiResult } from "@/core/network/http";
import {
  isServerOrderProvenUncaptured,
  isServerPaidRecoveryOrder,
} from "@/features/payments/utils/paymentRecovery";

const DEFAULT_SERVER_RECHECK_TIMEOUT_MS = 6_000;

export type DraftPaymentRecheckResult =
  | {
      kind: "uncaptured";
      orderId: string;
      order: Record<string, any> | null;
      source: "order-doc" | "gateway-recheck";
    }
  | {
      kind: "paid";
      orderId: string;
      order: Record<string, any> | null;
    }
  | {
      kind: "pending";
    };

export interface RecheckDraftPaymentInput {
  /** Internal Firestore `orders/{id}` id — NEVER the Razorpay `order_*` id. */
  internalOrderId?: string | null;
  /** Re-checked after every await; false aborts with a non-actionable pending. */
  shouldContinue?: () => boolean;
  /** Bounded ceiling on the HTTP recheck; tests may shorten it. */
  timeoutMs?: number;
}

type OrderReadResult = Awaited<ReturnType<typeof orderRepository.getOrder>>;

/**
 * STRICT UNCACHED order read (`getOrderFresh` hits the Firestore server, never
 * the session or local cache). Falls back to `getOrder` only for partially
 * mocked test harnesses that omit `getOrderFresh`; production exposes it.
 */
async function readFreshUncachedOrder(
  internalOrderId: string,
): Promise<OrderReadResult | undefined> {
  try {
    const repo = orderRepository as typeof orderRepository & {
      getOrderFresh?: (id: string) => Promise<OrderReadResult>;
    };
    return typeof repo.getOrderFresh === "function"
      ? await repo.getOrderFresh(internalOrderId)
      : await orderRepository.getOrder(internalOrderId);
  } catch {
    return undefined;
  }
}

async function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work.catch(() => undefined),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function isUsableInternalOrderId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  // Razorpay gateway order ids start with `order_`; Firestore draft ids in this
  // app never use that prefix. Refuse them so a gateway id can never be sent as
  // an internal order id.
  if (!trimmed || trimmed.startsWith("order_")) return false;
  return true;
}

function isDocProvenPaid(order: Record<string, any> | null): order is Record<string, any> {
  return !!order && isServerPaidRecoveryOrder(order) && !order.reconciliation;
}

export async function recheckDraftPayment(
  input: RecheckDraftPaymentInput,
): Promise<DraftPaymentRecheckResult> {
  const rawId = input.internalOrderId;
  if (!isUsableInternalOrderId(rawId)) return { kind: "pending" };
  const orderId = rawId.trim();
  const stillCurrent = (): boolean =>
    input.shouldContinue ? Boolean(input.shouldContinue()) : true;

  // 1. Strict fresh Firestore read first: existing server truth is sufficient
  //    when it already proves paid or uncaptured.
  const firstRes = await readFreshUncachedOrder(orderId);
  if (!stillCurrent()) return { kind: "pending" };
  const firstOrder = firstRes?.success ? (firstRes.data as Record<string, any> | null) : null;
  if (isDocProvenPaid(firstOrder)) {
    return { kind: "paid", orderId, order: firstOrder };
  }
  if (isServerOrderProvenUncaptured(firstOrder)) {
    return { kind: "uncaptured", orderId, order: firstOrder, source: "order-doc" };
  }

  // 2. Firestore alone could not prove non-capture: ask the server's live
  //    gateway recheck endpoint.
  if (typeof paymentsService?.recheckPaymentStatus !== "function") {
    return { kind: "pending" };
  }
  const timeoutMs =
    typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
      ? input.timeoutMs
      : DEFAULT_SERVER_RECHECK_TIMEOUT_MS;
  const recheckRes = await withTimeout<ApiResult<PaymentRecheckStatus>>(
    Promise.resolve(paymentsService.recheckPaymentStatus({ orderId })),
    timeoutMs,
  );
  if (!stillCurrent()) return { kind: "pending" };
  if (!recheckRes || !recheckRes.success) return { kind: "pending" };

  const outcome = recheckRes.data.outcome;
  if (outcome === "pending") return { kind: "pending" };

  // Both `uncaptured` and `paid` require a SECOND strict uncached Firestore
  // read: `uncaptured` must be corroborated by the server-stamped failed
  // payment on the order document, and `paid` refreshes the order for the
  // caller's finalize/paid-recovery path.
  const secondRes = await readFreshUncachedOrder(orderId);
  if (!stillCurrent()) return { kind: "pending" };
  const secondOrder = secondRes?.success ? (secondRes.data as Record<string, any> | null) : null;

  if (outcome === "paid") {
    return { kind: "paid", orderId, order: secondOrder ?? firstOrder };
  }

  // outcome === "uncaptured"
  if (isDocProvenPaid(secondOrder)) {
    return { kind: "paid", orderId, order: secondOrder };
  }
  if (isServerOrderProvenUncaptured(secondOrder)) {
    return { kind: "uncaptured", orderId, order: secondOrder, source: "gateway-recheck" };
  }
  return { kind: "pending" };
}
