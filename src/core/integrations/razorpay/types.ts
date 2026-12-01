/**
 * Re-export payment types for the Razorpay integration.
 *
 * The legacy runtime wrapper that used to live beside this file is gone — every
 * checkout path goes through `@/features/payments` (adapter + PaymentRepository
 * + paymentsService). This module is types-only on purpose: it is the stable
 * surface older imports depend on, nothing more.
 */
export type {
  PaymentMethod,
  PaymentOrder,
  PaymentResult,
  PaymentStatus,
  PaymentVerification,
  PaymentFailure,
  PaymentPreflight,
} from "@/features/payments/models";
