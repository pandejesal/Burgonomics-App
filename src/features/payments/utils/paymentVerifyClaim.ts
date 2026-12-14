/**
 * Cross-tab mutual exclusion for ONE server verify+finalize of a gateway
 * return.
 *
 * The pending gateway proof and the reconciliation record are persisted in
 * localStorage, so two tabs (a reloaded checkout, an older tab, the payment
 * route) can see the SAME proof and both post verify + finalize, double
 * navigating and double-driving the order. A Web Lock serializes the owner;
 * where the Web Locks API is unavailable a durable localStorage claim with an
 * expiry timestamp is the fallback.
 *
 * The claim is held from persisting the pending proof through verify+finalize.
 * The winner publishes the finalized order id before releasing, so a waiting
 * tab adopts the result instead of verifying again. This is NOT the server's
 * authority: verify/finalize stay idempotent. The claim only removes duplicate
 * calls and double navigation.
 *
 * A crashed holder is recovered by expiry: the browser drops a dead Web Lock,
 * and the durable record stops blocking once `expiresAtMs` has passed.
 */

export const PAYMENT_VERIFY_CLAIM_BASE_KEY = "burgonomics.payment_verify_claim.v1";
/** A crashed holder stops blocking after this long. */
export const PAYMENT_VERIFY_CLAIM_TTL_MS = 2 * 60 * 1000;
/** How long a losing tab waits for the winner before showing in-progress. */
export const PAYMENT_VERIFY_WAIT_MS = 15 * 1000;

/** Idempotent handle on the claim. */
export interface PaymentVerifyClaim {
  /**
   * Passing the finalized order id publishes it for waiting tabs (the record
   * is kept until its TTL so they can adopt it); without one the claim is
   * cleared and another tab may verify.
   */
  release: (finalizedOrderId?: string | null) => void;
}

export type PaymentVerifyClaimOutcome =
  | { status: "acquired"; claim: PaymentVerifyClaim }
  | { status: "finalized"; orderId: string }
  | { status: "busy" };

export interface PaymentVerifyClaimOptions {
  waitMs?: number;
  pollMs?: number;
  now?: () => number;
  ttlMs?: number;
}

interface ClaimRecord {
  uid: string;
  scope: string;
  token: string;
  expiresAtMs: number;
  updatedAtMs: number;
  finalizedOrderId?: string;
}

type Attempt =
  | { kind: "acquired"; claim: PaymentVerifyClaim }
  | { kind: "finalized"; orderId: string }
  | { kind: "busy" }
  | { kind: "unavailable" };

/** Same-tab stand-in when localStorage is unavailable (private mode/quota). */
const memoryRecords = new Map<string, ClaimRecord>();

export function paymentVerifyClaimKey(uid: string | null | undefined, scope: string): string {
  return `${PAYMENT_VERIFY_CLAIM_BASE_KEY}:${uid ?? "anon"}:${scope}`;
}

export function hasPaymentVerifyClaimLockSupport(): boolean {
  try {
    return typeof navigator !== "undefined" && typeof navigator.locks?.request === "function";
  } catch {
    return false;
  }
}

function storage(): Storage | null {
  try {
    return typeof window !== "undefined" && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

function readRecord(key: string): ClaimRecord | null {
  const store = storage();
  if (store) {
    try {
      const raw = store.getItem(key);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<ClaimRecord>;
      if (
        !parsed ||
        typeof parsed.token !== "string" ||
        typeof parsed.expiresAtMs !== "number" ||
        !Number.isFinite(parsed.expiresAtMs)
      ) {
        return null;
      }
      return parsed as ClaimRecord;
    } catch {
      return null;
    }
  }
  return memoryRecords.get(key) ?? null;
}

function writeRecord(key: string, record: ClaimRecord): void {
  const store = storage();
  if (store) {
    try {
      store.setItem(key, JSON.stringify(record));
      return;
    } catch {
      // Quota/blocked storage: fall back to this tab's memory only.
    }
  }
  memoryRecords.set(key, record);
}

function clearRecord(key: string, token: string): void {
  const current = readRecord(key);
  if (current && current.token !== token) return;
  const store = storage();
  if (store) {
    try {
      store.removeItem(key);
    } catch {
      // ignore
    }
  }
  memoryRecords.delete(key);
}

function newToken(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
  } catch {
    // fall through
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function publishRelease(
  key: string,
  token: string,
  now: () => number,
  ttlMs: number,
  finalizedOrderId?: string | null,
): void {
  const current = readRecord(key);
  if (current?.token !== token) return;
  if (finalizedOrderId) {
    writeRecord(key, {
      ...current,
      finalizedOrderId,
      expiresAtMs: now() + ttlMs,
      updatedAtMs: now(),
    });
    return;
  }
  clearRecord(key, token);
}

/** Best-effort compare-and-set claim over shared storage. */
function durableAttempt(
  key: string,
  uid: string,
  scope: string,
  now: () => number,
  ttlMs: number,
): Attempt {
  const existing = readRecord(key);
  if (existing?.finalizedOrderId) {
    return { kind: "finalized", orderId: existing.finalizedOrderId };
  }
  if (existing && existing.expiresAtMs > now()) return { kind: "busy" };
  const token = newToken();
  writeRecord(key, {
    uid,
    scope,
    token,
    expiresAtMs: now() + ttlMs,
    updatedAtMs: now(),
  });
  // localStorage has no CAS: re-reading makes the LAST writer lose in the
  // common interleaving (the earlier writer sees the other token here).
  // A simultaneous write can still slip through; the server's idempotent
  // verify/finalize remains the authority for that residual race.
  const confirmed = readRecord(key);
  if (confirmed?.token !== token) return { kind: "busy" };
  let released = false;
  return {
    kind: "acquired",
    claim: {
      release: (finalizedOrderId) => {
        if (released) return;
        released = true;
        publishRelease(key, token, now, ttlMs, finalizedOrderId);
      },
    },
  };
}

async function webLockAttempt(
  key: string,
  uid: string,
  scope: string,
  now: () => number,
  ttlMs: number,
): Promise<Attempt> {
  const existing = readRecord(key);
  if (existing?.finalizedOrderId) {
    return { kind: "finalized", orderId: existing.finalizedOrderId };
  }

  let granted = false;
  let errored = false;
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
    if (lock === null) return;
    granted = true;
    await held;
  });
  void request.catch(() => {
    errored = true;
  });
  await Promise.race([
    started,
    request.then(
      () => undefined,
      () => undefined,
    ),
  ]);

  if (errored) return { kind: "unavailable" };
  if (!granted) {
    const record = readRecord(key);
    if (record?.finalizedOrderId) return { kind: "finalized", orderId: record.finalizedOrderId };
    return { kind: "busy" };
  }

  const token = newToken();
  writeRecord(key, {
    uid,
    scope,
    token,
    expiresAtMs: now() + ttlMs,
    updatedAtMs: now(),
  });
  let released = false;
  return {
    kind: "acquired",
    claim: {
      release: (finalizedOrderId) => {
        if (released) return;
        released = true;
        // Publish BEFORE dropping the lock so a queued tab always sees it.
        publishRelease(key, token, now, ttlMs, finalizedOrderId);
        releaseHeld();
      },
    },
  };
}

/**
 * Try to own the verify+finalize for `scopeId` (a payment/order identity both
 * tabs derive from the same persisted proof).
 *
 * Resolves `finalized` when another tab already completed it, `busy` when the
 * winner neither finished nor released within `waitMs` (show in-progress and
 * keep the guard), and `acquired` when this tab may post verify.
 */
export async function acquirePaymentVerifyClaim(
  uid: string | null | undefined,
  scopeId: string,
  options: PaymentVerifyClaimOptions = {},
): Promise<PaymentVerifyClaimOutcome> {
  const owner = uid ?? "anon";
  const key = paymentVerifyClaimKey(owner, scopeId);
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? PAYMENT_VERIFY_CLAIM_TTL_MS;
  const waitMs = options.waitMs ?? PAYMENT_VERIFY_WAIT_MS;
  const pollMs = options.pollMs ?? 100;
  const locksSupported = hasPaymentVerifyClaimLockSupport();

  const attemptOnce = async (): Promise<Attempt> =>
    locksSupported
      ? await webLockAttempt(key, owner, scopeId, now, ttlMs)
      : durableAttempt(key, owner, scopeId, now, ttlMs);

  let attempt = await attemptOnce();
  if (attempt.kind === "unavailable") {
    // A broken LockManager is an availability problem, never proof another tab
    // is paying: proceed under the durable/in-memory claim instead of blocking.
    attempt = durableAttempt(key, owner, scopeId, now, ttlMs);
  }
  if (attempt.kind === "acquired") return { status: "acquired", claim: attempt.claim };
  if (attempt.kind === "finalized") return { status: "finalized", orderId: attempt.orderId };

  const deadline = now() + waitMs;
  for (;;) {
    const record = readRecord(key);
    if (record?.finalizedOrderId) {
      return { status: "finalized", orderId: record.finalizedOrderId };
    }
    // With Web Locks, retry the lock itself even while a durable record is
    // still stamped: a crashed holder's lock is already gone, and overwriting
    // its stale record is the correct recovery. Without Web Locks only an
    // absent/expired record can be taken over.
    if (locksSupported || !record || record.expiresAtMs <= now()) {
      const retry = await attemptOnce();
      if (retry.kind === "acquired") return { status: "acquired", claim: retry.claim };
      if (retry.kind === "finalized") return { status: "finalized", orderId: retry.orderId };
    }
    if (now() >= deadline) return { status: "busy" };
    await sleep(pollMs);
  }
}
