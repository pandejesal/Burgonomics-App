/**
 * Cross-tab mutual exclusion for opening ONE Razorpay modal.
 *
 * The checkout state (cart, payment ids, reconciliation record) lives in
 * localStorage, so two tabs can reach the gateway with the SAME Razorpay order
 * and both open a payable modal. A Web Lock held for the modal's lifetime makes
 * the second tab fail soft instead.
 *
 * Fail open when the Web Locks API is unavailable (older browser, native
 * shell): a single app instance is all we can prove there, and an availability
 * guard must never block a legitimate payment. Contention (`ifAvailable`
 * yields no lock) is the only case that reports "busy".
 */

export interface GatewayTabLock {
  /** Idempotent. */
  release: () => void;
}

export function hasGatewayTabLockSupport(): boolean {
  return typeof navigator !== "undefined" && typeof navigator.locks?.request === "function";
}

/**
 * Account-scoped key, optionally narrowed to one outlet.
 *
 * It must NOT be derived from the basket (or a gateway order id): the cart
 * store has no cross-tab sync, so two tabs of the same checkout can hold
 * different in-memory baskets (one quantity edit) and mint different gateway
 * order ids. Either would make the keys differ and let both tabs open a
 * payable modal for the same account. The lock is therefore per account (and
 * per outlet when one is known), so any two in-flight gateway modals contend.
 */
export function gatewayTabLockKey(
  uid: string | null | undefined,
  outletId?: string | null,
): string {
  return `burgonomics:razorpay:${uid ?? "anon"}${outletId ? `:${outletId}` : ""}:gateway-modal`;
}

/**
 * Try to take the lock without queueing. Resolves `null` when another tab
 * holds it, a lock object otherwise (a no-op lock when the API is missing).
 */
export async function acquireGatewayTabLock(key: string): Promise<GatewayTabLock | null> {
  if (!hasGatewayTabLockSupport()) {
    return { release: () => {} };
  }

  let granted = false;
  let lockErrored = false;
  let releaseHeld!: () => void;
  const held = new Promise<void>((resolve) => {
    releaseHeld = resolve;
  });
  let signalStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    signalStarted = resolve;
  });

  const request = navigator.locks.request(key, { ifAvailable: true }, async (lock) => {
    signalStarted();
    // Spec: the callback still runs with `null` when ifAvailable loses.
    // Only an explicit null is a loss; a harness that invokes the callback
    // without passing the lock at all is treated as granted.
    if (lock === null) return;
    granted = true;
    // Hold until the modal's outcome releases it (or the tab dies, which the
    // browser handles by dropping the lock).
    await held;
  });
  // Never leave an unhandled rejection when the LockManager itself fails.
  void request.catch(() => {
    lockErrored = true;
  });
  // Some environments (and test doubles) short-circuit by resolving the
  // request without invoking the callback; settle on either signal.
  await Promise.race([
    started,
    request.then(
      () => undefined,
      () => undefined,
    ),
  ]);

  if (!granted) {
    // A broken LockManager is an availability problem, not proof another tab
    // is paying: fail open. A genuine contention is reported as busy.
    return lockErrored ? { release: () => {} } : null;
  }

  let released = false;
  return {
    release: () => {
      if (released) return;
      released = true;
      releaseHeld();
    },
  };
}
