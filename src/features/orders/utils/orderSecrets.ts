/**
 * Delivery-handover code family: the plaintext code, its verifier hash, the
 * attempt counter and the lock deadline. These are server-side secrets that
 * can exist on the order document the customer reads, but they must never
 * ride into the persisted orders cache or a published snapshot.
 * `deliveryOtpConsumedAt` / `deliveryOtpVersion` are customer-visible
 * lifecycle facts, not secrets, and stay.
 */
const ORDER_SECRET_KEYS = [
  "deliveryOtp",
  "deliveryOtpHash",
  "deliveryOtpAttempts",
  "deliveryOtpLockedUntil",
] as const;

function withoutSecrets(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const copy = { ...(value as Record<string, unknown>) };
  for (const key of ORDER_SECRET_KEYS) delete copy[key];
  return copy;
}

/**
 * Copy of an order with the handover-code family stripped at the top level
 * and inside `payment` and `meta` (the three places a raw order document has
 * carried it). Everything else passes through untouched.
 */
export function sanitizeOrderSecrets<T>(order: T): T {
  if (!order || typeof order !== "object" || Array.isArray(order)) return order;
  const clean = withoutSecrets(order) as Record<string, unknown>;
  for (const block of ["payment", "meta"]) {
    if (clean[block] !== undefined) clean[block] = withoutSecrets(clean[block]);
  }
  return clean as T;
}
