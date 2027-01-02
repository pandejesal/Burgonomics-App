/**
 * Shared route-hydration recovery bootstrap for `/checkout` and `/payment`.
 *
 * Promotes two previously orphaned interruption traces into durable
 * reconciliation + verification BEFORE the route opens PAY again:
 *  1. Signed Razorpay redirect callback URL query params returned from a
 *     mobile browser / UPI / 3DS redirect (`razorpay_payment_id`,
 *     `razorpay_order_id`, `razorpay_signature`).
 *  2. A surviving `burg.rzp.openModal` sessionStorage marker written right before
 *     `rzp.open()` when the OS/WebView reloaded or killed the tab mid-payment.
 */
import type { PaymentResult } from "@/features/payments/models";
import { persistPaymentReconciliation } from "@/features/payments/state/paymentStore";
import {
  clearOpenModalMarker,
  consumeRazorpayRedirectParams,
  consumeStaleOpenModalMarker,
} from "@/features/payments/utils/paymentRecovery";

export type BootstrappedPaymentInterruption =
  | {
      kind: "redirect";
      internalOrderId: string | null;
      gatewayOrderId: string;
      paymentResult: PaymentResult;
    }
  | {
      kind: "modal_marker";
      internalOrderId: string;
      gatewayOrderId: string;
    };

export interface BootstrapInterruptedPaymentInput {
  uid: string;
  resumeOrderId?: string | null;
  basketHash: string | null;
  pendingInternalOrderId?: string | null;
  storeInternalOrderId?: string | null;
  hasPendingResult: boolean;
  hasActiveReconciliation: boolean;
  persistPendingResult: (uid: string, result: PaymentResult, basketHash?: string | null) => void;
}

export function bootstrapInterruptedPayment(
  input: BootstrapInterruptedPaymentInput,
): BootstrappedPaymentInterruption | null {
  const {
    uid,
    resumeOrderId = null,
    basketHash,
    pendingInternalOrderId = null,
    storeInternalOrderId = null,
    hasPendingResult,
    hasActiveReconciliation,
    persistPendingResult,
  } = input;

  const redirect = consumeRazorpayRedirectParams();
  if (redirect) {
    clearOpenModalMarker();
    const internalOrderId = resumeOrderId || storeInternalOrderId || pendingInternalOrderId || null;
    const paymentResult: PaymentResult = {
      orderId: redirect.orderId,
      paymentId: redirect.paymentId,
      signature: redirect.signature,
      method: "online",
      ...(internalOrderId ? { internalOrderId } : {}),
    };
    try {
      persistPendingResult(uid, paymentResult, basketHash);
    } catch {
      // Non-fatal: the returned paymentResult is still passed into verification.
    }
    try {
      persistPaymentReconciliation(uid, {
        internalOrderId,
        gatewayOrderId: redirect.orderId,
        reason: "PAYMENT_SYNC_PENDING",
        basketHash,
        paymentId: redirect.paymentId,
      });
    } catch {
      // Storage unavailable: caller still activates in-memory reconciliation.
    }
    return {
      kind: "redirect",
      internalOrderId,
      gatewayOrderId: redirect.orderId,
      paymentResult,
    };
  }

  if (hasPendingResult || hasActiveReconciliation) return null;

  const marker = consumeStaleOpenModalMarker();
  if (!marker) return null;
  // Never promote another account's breadcrumb on a shared device.
  if (marker.uid && marker.uid !== uid) return null;

  const internalOrderId =
    marker.internalOrderId ||
    resumeOrderId ||
    pendingInternalOrderId ||
    storeInternalOrderId ||
    null;
  if (!internalOrderId) return null;

  clearOpenModalMarker();
  try {
    persistPaymentReconciliation(uid, {
      internalOrderId,
      gatewayOrderId: marker.gatewayOrderId,
      reason: "PAYMENT_SYNC_PENDING",
      basketHash,
    });
  } catch {
    // Storage unavailable: caller still activates in-memory reconciliation.
  }
  return {
    kind: "modal_marker",
    internalOrderId,
    gatewayOrderId: marker.gatewayOrderId,
  };
}
