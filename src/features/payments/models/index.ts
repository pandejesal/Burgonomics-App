/**
 * Payments domain models — the frontend contract.
 *
 * The real backend will fill these with Razorpay order metadata,
 * signed intents, and verification receipts. Screens and repositories
 * consume these types today via mock implementations so no UI change
 * is required when the live gateway is wired.
 */
import type { Money } from "@/core/models";

export type PaymentMethod = "online" | "cash" | "upi" | "card" | "netbanking" | "wallet";

export type PaymentStatus =
  "idle" | "preparing" | "waiting" | "success" | "failed" | "cancelled" | "retrying" | "error";

/**
 * The server-computed pricing breakdown echoed on a gateway order
 * (`pricing` in the createPaymentOrder response, fresh and reused intents
 * alike). `discount` is the marker the repository's reuse guard keys on: a
 * discounted gateway order must be re-authorized server-side on every retry,
 * never handed back from the local cache.
 */
export interface PaymentOrderPricing {
  foodSubtotal?: number;
  packagingFee?: number;
  deliveryFee?: number;
  gst?: number;
  cgst?: number;
  sgst?: number;
  /** Coupon discount in rupees, server-computed. */
  discount?: number;
  loyaltyDiscount?: number;
  grandTotal?: number;
  pricingDegraded?: boolean;
  freeDeliveryApplied?: boolean;
  freeDeliveryThresholdPaise?: number;
  split?: Record<string, number>;
}

export interface PaymentOrder {
  /**
   * Razorpay gateway order id (`order_XXXX`). Kept as `orderId` for the
   * existing adapter/checkout contract; `razorpayOrderId` mirrors it under
   * the canonical PAYMENTS_CONTRACT_SPEC §1 name.
   */
  orderId: string;
  /** Canonical gateway order id (alias of `orderId`). */
  razorpayOrderId?: string;
  /** Razorpay key id (publishable, safe to ship to the client). */
  keyId: string;
  /** Gateway amount in rupees (server reprices authoritatively). */
  amount: Money;
  /** Gateway amount in paise — canonical per PAYMENTS_CONTRACT_SPEC §1. */
  amountPaise?: number;
  currency: "INR";
  receipt: string;
  /** Opaque metadata the backend attaches (checkoutToken, store, fulfillment). */
  meta?: Record<string, unknown>;
  /**
   * Server pricing breakdown carried through normalization. Absent only when
   * the server response carried none (legacy builds); the repository then
   * falls back to the coupon code itself for its reuse guard.
   */
  pricing?: PaymentOrderPricing;
}

export interface PaymentResult {
  /** Razorpay gateway order id (`order_XXXX`). */
  orderId: string;
  paymentId: string;
  signature: string;
  method: PaymentMethod;
  /**
   * Internal Firestore order id created BEFORE the gateway opened
   * (PAYMENTS_CONTRACT_SPEC §3). Verification binds the gateway payment to
   * this order, not to the gateway id.
   */
  internalOrderId?: string;
}

export interface PaymentVerification {
  verified: boolean;
  /** Final backend order id, ready to be shown on the confirmation screen. */
  confirmedOrderId: string;
  /** Gateway order id that was verified (when the server echoes it). */
  razorpayOrderId?: string;
  /** Captured Razorpay payment id (handover/support reference). */
  paymentId?: string;
  /** Delivery handover OTP plaintext returned by the server (verify path only). */
  deliveryOtp?: string;
  /** Route split outcome when present. */
  transfer?: unknown;
}

export interface PaymentFailure {
  code: string;
  message: string;
  retryable: boolean;
  method?: PaymentMethod;
  /** Razorpay payment id when money actually moved (paid-but-no-order). */
  paymentId?: string;
}

export interface PaymentPreflight {
  valid: boolean;
  issues: Array<{
    code:
      | "cart_empty"
      | "no_store"
      | "no_fulfillment"
      | "no_address"
      | "out_of_range"
      | "not_authenticated"
      | "min_order"
      | "closed_store"
      | "cart_invalid";
    message: string;
  }>;
}
