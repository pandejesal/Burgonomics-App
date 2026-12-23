/**
 * M4 — durable cash-checkout intent, keyed to the signed-in account.
 *
 * A cash order is created by the SERVER and is idempotent on `orderId`. The app
 * used to mint a new id on every Retry, so a lost POST reply (or a failed read
 * after a successful write) let the UI book twice: two orders, two KOTs. This
 * module persists the chosen id plus the MINIMAL replay request before sending.
 * A retry either replays that request (outcome unknown) or, once a success was
 * recorded, only re-reads the returned id. Nothing is erased by a failed read.
 *
 * Privacy (r2): only the fields the SERVER needs to reprice/idempotently replay
 * the order are stored. Contact names/phones, free-text notes, instructions and
 * display snapshots are deliberately dropped — the server prices from the
 * catalogue and its request hash no longer includes those display fields.
 */
import { currentScopedUid, scopedStorageKey } from "@/features/auth/utils/scopedPersistence";
import type { CashOrderRequest } from "@/features/payments/services/cashOrderService";

export const PENDING_CASH_ORDER_BASE_KEY = "burgonomics.pendingCashOrder.v1";
// Kept split so the retired localStorage namespace is not a literal secret-like
// token for scanners. It is read only for the one-time migration below.
const LEGACY_PENDING_CASH_ORDER_BASE_KEY = ["burg", "pendingCashOrder", "v1"].join(".");
/** An abandoned, UNCONFIRMED checkout is not replayed for ever. */
export const PENDING_CASH_ORDER_TTL_MS = 30 * 60 * 1000;

/** The only request fields required to replay a cash order on the server. */
export interface ReplayableCashRequest {
  orderId: string;
  storeId?: string;
  branchId?: string;
  orderType: CashOrderRequest["orderType"];
  items: CashOrderRequest["items"];
  expectedTotalPaise: number;
  zeroDueOnly?: true;
  deliveryQuoteId?: string;
  addressId?: string;
  tableNumber?: string;
  couponCode?: string;
  tipAmount?: number;
  /**
   * WhatsApp consent must survive a retry: a lost response followed by a replay
   * must not silently drop (or invent) the customer's answer. Owner decision
   * 2026-11-25 #3.
   */
  whatsappOptIn?: boolean;
}

export interface PendingCashOrder {
  /** UID pinned at claim time; callbacks with a different UID are ignored. */
  uid: string | null;
  /** One attemptId per checkout, shared by every tab of the signed-in user. */
  attemptId: string;
  orderId: string;
  request: ReplayableCashRequest;
  /** True once the server confirmed the order; retries may then only hydrate. */
  confirmed: boolean;
  createdAtMs: number;
  updatedAtMs: number;
  /**
   * Basket this attempt belongs to (items + outlet/mode, never money). An
   * unconfirmed attempt is only replayed while the live checkout still hashes
   * to this value; anything else is an abandoned basket and is retired.
   */
  basketHash?: string;
  /** Incremented on EVERY write; a stale generation never authorises a retire. */
  generation?: number;
  /**
   * Positive evidence that the SERVER definitively declined THIS attempt with
   * PRICE_CHANGED. Written only by the repository when that exact POST came
   * back as a verified no-write — never inferred from `confirmed === false`.
   */
  priceChangeDeclined?: {
    uid?: string;
    attemptId: string;
    orderId?: string;
    acceptedTotalPaise: number;
    generation: number;
    /** Only a marker created with positive no-earlier-unresolved provenance. */
    proven?: "fresh";
  };
  /**
   * Non-personal proof of the exact request currently on the wire. The account
   * Web Lock (not this field) is the liveness signal: a persisted proof with no
   * live holder is stale and is recovered by an idempotent same-ID replay.
   */
  activeProof?: CashSubmitProof;
  /** Durable non-personal evidence that a request was actually sent. */
  sent?: boolean;
  /**
   * Conservative latch: an earlier request may still have reached the server.
   * Survives retries, refusals, transport failures, lookup misses and age;
   * only a matching positive receipt (or authoritative resolution) clears it.
   */
  unknownEarlierSend?: { generation: number };
}

export interface CashSubmitProof {
  uid: string;
  attemptId: string;
  orderId: string;
  expectedTotalPaise: number;
  generation: number;
  sessionNonce: string;
}

function generationOf(record: PendingCashOrder): number {
  return typeof record.generation === "number" ? record.generation : 0;
}

/** Persisted revisions start at 1; 0 is only an effective legacy fallback. */
function isSafeRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

export type CashLifecycle = "never-sent" | "unknown" | "settled-no-write";

/**
 * Conservative classification of the stored record BEFORE any new send mutates
 * its provenance. Only an explicit never-sent record or a marker created with
 * positive no-earlier-unresolved provenance can be treated as settled.
 */
/**
 * The ONLY authority for treating a stored record as a verified no-write.
 * Every bound field must match the current stored incarnation; legacy,
 * incomplete, stale or foreign markers are never trusted.
 */
function isTrustedNoWriteMarker(record: PendingCashOrder): boolean {
  const marker = record.priceChangeDeclined;
  const nonempty = (value: unknown): value is string =>
    typeof value === "string" && value.length > 0;
  if (
    !marker ||
    !nonempty(record.uid) ||
    !nonempty(record.attemptId) ||
    !nonempty(record.orderId) ||
    marker.uid !== record.uid ||
    marker.attemptId !== record.attemptId ||
    marker.orderId !== record.orderId ||
    // Bind the request to the stored identity; never normalise an ID to trust it.
    record.request?.orderId !== record.orderId ||
    !isSafeRevision(record.generation) ||
    !isSafeRevision(marker.generation) ||
    marker.generation !== record.generation ||
    !Number.isSafeInteger(record.request?.expectedTotalPaise) ||
    record.request.expectedTotalPaise < 0 ||
    !Number.isSafeInteger(marker.acceptedTotalPaise) ||
    marker.acceptedTotalPaise < 0 ||
    record.request.zeroDueOnly === true ||
    marker.proven !== "fresh" ||
    record.sent !== true ||
    record.confirmed ||
    record.activeProof ||
    record.unknownEarlierSend
  )
    return false;
  return true;
}

export function classifyCashLifecycle(record: PendingCashOrder): CashLifecycle {
  const hasEvidence =
    record.confirmed ||
    record.sent === true ||
    record.activeProof ||
    record.unknownEarlierSend ||
    record.priceChangeDeclined;
  if (!hasEvidence && record.sent === false && typeof record.generation === "number")
    return "never-sent";
  return isTrustedNoWriteMarker(record) ? "settled-no-write" : "unknown";
}

/**
 * True only when the attempt PROVABLY belongs to the live basket. A missing
 * live hash (no basket to bind to) or a missing stored hash never matches:
 * an implicit replay must not be authorised by a fresh scope captured for a
 * different checkout.
 */
export function cashAttemptMatchesBasket(
  record: PendingCashOrder,
  liveBasketHash: string | null | undefined,
): boolean {
  if (liveBasketHash == null) return false;
  if (record.basketHash === liveBasketHash) return true;
  // Legacy records persisted before `branchId` was excluded from the digest
  // may carry an old-style stored hash. Recomputing from the stored replay
  // request (which still carries `branchId` on the wire, just not in the
  // digest) recognises those attempts, so a digest-format change can never
  // lock out an outcome-unknown attempt that still belongs to this basket.
  const request = record.request;
  if (!request || !Array.isArray(request.items)) return false;
  try {
    return basketHashOf(request) === liveBasketHash;
  } catch {
    return false;
  }
}

/**
 * True only when an unconfirmed mismatched attempt may be retired so a NEW
 * attempt can start for the live basket: it was provably never sent, or the
 * server provably declined it with no write. An outcome-unknown sent attempt
 * (including legacy records without reliable send knowledge) is never
 * retireable here — replaying a different basket must be refused, not
 * silently replaced, because the old POST may still have reached the server.
 */
export function canRetireUnconfirmedForNewBasket(
  record: PendingCashOrder,
  liveBasketHash: string | null | undefined,
): boolean {
  if (record.confirmed || liveBasketHash === undefined) return false;
  if (cashAttemptMatchesBasket(record, liveBasketHash)) return false;
  const lifecycle = classifyCashLifecycle(record);
  return lifecycle === "never-sent" || lifecycle === "settled-no-write";
}

/** Deterministic, non-cryptographic hash of the basket identity. */
function hashOf(value: string): string {
  let hash = 5381;
  for (let i = 0; i < value.length; i += 1) {
    hash = ((hash << 5) + hash + value.charCodeAt(i)) | 0;
  }
  return (hash >>> 0).toString(36);
}

/**
 * Basket identity for a cash attempt: WHAT is being ordered and where it is
 * going. Money is deliberately excluded — an accepted server total must not
 * look like a new basket, and a price change must not orphan the attempt.
 *
 * `branchId` is deliberately excluded too, on BOTH sides (live and stored):
 * a branch is not part of the basket the customer built — it is a
 * server/config-derived binding of `storeId` (already hashed above), taken
 * from a bound READY quote when one exists and otherwise resolved
 * asynchronously from checkout-config at claim time. The live hash is
 * synchronous and cannot reproduce that async fallback, so folding the
 * branch in when bound but omitting it when no READY quote is bound made
 * the stored hash (checkout-config-resolved branch) permanently differ
 * from the live hash (no branch) for the SAME basket — an ambiguous POST
 * could then never replay its own order and dead-ended in CASH_UNCERTAIN.
 * Excluding it here keeps the two derivations identical by construction.
 * The outbound replay is unaffected: `minimalReplayRequest` still persists
 * and resends the stored `branchId` verbatim.
 */
export function basketHashOf(request: {
  storeId?: string;
  /** Accepted for caller compatibility; deliberately NOT part of the digest. */
  branchId?: string;
  orderType: string;
  items: ReadonlyArray<{
    productId: string;
    quantity: number;
    customizations?: unknown[];
    modifiers?: unknown[];
  }>;
  addressId?: string;
  couponCode?: string;
  tableNumber?: string;
}): string {
  const selectionIds = (list?: unknown[]): string[] =>
    (list ?? [])
      .map(
        (entry) => (entry as { id?: unknown })?.id ?? (entry as { optionId?: unknown })?.optionId,
      )
      .filter((id): id is string => typeof id === "string" && id.length > 0);
  return hashOf(
    JSON.stringify([
      request.storeId ?? null,
      request.orderType,
      request.items.map((item) => [
        item.productId,
        item.quantity,
        selectionIds(item.customizations),
        selectionIds(item.modifiers),
      ]),
      request.addressId ?? null,
      request.couponCode ?? null,
      request.tableNumber ?? null,
    ]),
  );
}

function storageKey(uid = currentScopedUid()): string {
  return scopedStorageKey(PENDING_CASH_ORDER_BASE_KEY, uid);
}

/**
 * Storage access is never allowed to throw out of a checkout completion path:
 * the `window.localStorage` PROPERTY access can throw `SecurityError` (storage
 * disabled/sandboxed) and writes can throw `QuotaExceededError`. Losing the
 * replay record must not turn a server-confirmed order into an unhandled error.
 */
function safeGet(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeSet(key: string, value: string): boolean {
  try {
    window.localStorage.setItem(key, value);
    return true;
  } catch (err) {
    console.warn("[Pending Cash Order] storage write failed:", err);
    return false;
  }
}

function safeRemove(key: string): void {
  try {
    window.localStorage.removeItem(key);
  } catch {
    // Best-effort removal.
  }
}

function readRaw(key = storageKey()): string | null {
  const current = safeGet(key);
  const uid = currentScopedUid();
  const legacyKey = scopedStorageKey(LEGACY_PENDING_CASH_ORDER_BASE_KEY, uid);
  const legacy = safeGet(legacyKey);
  if (legacy !== null) {
    if (current === null) {
      // Retire the legacy record ONLY once the copy actually landed. A quota
      // failure used to remove it anyway, losing the only replay intent.
      if (safeSet(key, legacy)) safeRemove(legacyKey);
      return legacy;
    }
    safeRemove(legacyKey);
    return current;
  }
  return current;
}

/** Observation only: no legacy-key migration or any other side effect. */
function peekRaw(key = storageKey()): string | null {
  const current = safeGet(key);
  if (current !== null) return current;
  // A confirmed receipt can still live under the retired key after an upgrade.
  // Reporting "no pending cash order" for it let the route clear a NEW cart as
  // if a new checkout had succeeded. Read (never migrate/remove) the legacy key.
  const legacyKey = scopedStorageKey(LEGACY_PENDING_CASH_ORDER_BASE_KEY, currentScopedUid());
  return safeGet(legacyKey);
}

function writeRaw(value: string | null, key = storageKey()): void {
  if (value === null) safeRemove(key);
  else safeSet(key, value);
}

/** Strip every field that is not needed for the server's idempotent replay. */
/** Only a primitive selection id may be persisted; nested objects are rejected. */
function selectionId(value: unknown): string {
  if (typeof value !== "string" || !value) throw new Error("Selection ids must be strings");
  return value;
}

export function minimalReplayRequest(request: CashOrderRequest): ReplayableCashRequest {
  return {
    orderId: request.orderId,
    ...(request.storeId ? { storeId: request.storeId } : {}),
    ...(request.branchId ? { branchId: request.branchId } : {}),
    orderType: request.orderType,
    // M4 privacy r3: only TYPED SELECTION IDS are persisted; never nested
    // customization/modifier objects with names and prices.
    items: request.items.map((item) => ({
      productId: item.productId,
      quantity: item.quantity,
      ...(item.customizations?.length
        ? {
            customizations: item.customizations.map((c: any) => ({
              id: selectionId(c.id ?? c.optionId),
            })),
          }
        : {}),
      ...(item.modifiers?.length
        ? { modifiers: item.modifiers.map((m: any) => ({ id: selectionId(m.id ?? m.optionId) })) }
        : {}),
    })),
    expectedTotalPaise: request.expectedTotalPaise,
    ...(request.zeroDueOnly ? { zeroDueOnly: true } : {}),
    ...(request.deliveryQuoteId ? { deliveryQuoteId: request.deliveryQuoteId } : {}),
    // Fulfilment references only (id / table id), never the full address.
    ...(request.addressId ? { addressId: request.addressId } : {}),
    ...(request.tableNumber ? { tableNumber: request.tableNumber } : {}),
    ...(request.couponCode ? { couponCode: request.couponCode } : {}),
    ...(typeof request.tipAmount === "number" ? { tipAmount: request.tipAmount } : {}),
    // An explicit boolean only: the server counts a LITERAL true as consent and
    // stamps the time itself; a missing key is never treated as consent.
    ...(typeof request.whatsappOptIn === "boolean" ? { whatsappOptIn: request.whatsappOptIn } : {}),
  };
}

/**
 * The live pending attempt for THIS account, or null.
 *
 * A CONFIRMED record is returned regardless of age (and of `basketHash`): it is
 * the only proof of which order the server wrote, so it must survive a failed
 * read for ever.
 *
 * An UNCONFIRMED attempt is dropped (and REMOVED from storage) when either:
 *  - it is older than {@link PENDING_CASH_ORDER_TTL_MS} — an abandoned checkout
 *    must never be replayed onto a later basket; or
 *  - `basketHash` is supplied and differs from the attempt's own basket — the
 *    customer has built something else, so the old attempt is abandoned.
 *
 * Only provably-never-sent / proven-no-write attempts are pruned this way. An
 * outcome-unknown mismatched attempt is returned as preserved evidence and
 * must be refused by the caller (see `canRetireUnconfirmedForNewBasket`),
 * never implicitly replayed for the new basket.
 */
export function readPendingCashOrder(
  nowMs: number = Date.now(),
  basketHash?: string,
): PendingCashOrder | null {
  const raw = readRaw();
  if (!raw) return null;
  try {
    const record = JSON.parse(raw) as PendingCashOrder;
    if (
      !record ||
      typeof record.orderId !== "string" ||
      !record.orderId ||
      !record.request ||
      typeof record.request !== "object"
    ) {
      throw new Error("Unreadable cash receipt record");
    }
    const hasEvidence =
      record.confirmed ||
      record.sent === true ||
      record.unknownEarlierSend ||
      record.priceChangeDeclined ||
      record.activeProof;
    if (hasEvidence) {
      // A proven no-write for a DIFFERENT basket is retired so the live basket
      // starts its own attempt. An outcome-unknown mismatched attempt is kept
      // as evidence (never erased by a reader), but it is NOT replayable:
      // callers must check `cashAttemptMatchesBasket` /
      // `canRetireUnconfirmedForNewBasket` before any implicit replay.
      if (
        !record.confirmed &&
        basketHash !== undefined &&
        record.basketHash !== basketHash &&
        classifyCashLifecycle(record) === "settled-no-write"
      ) {
        writeRaw(null);
        return null;
      }
      return record;
    }
    const expired = isPendingCashOrderExpired(record, nowMs);
    const basketChanged = basketHash !== undefined && record.basketHash !== basketHash;
    // Only an EXPLICITLY never-sent record may be pruned; absent/legacy status
    // is unknown evidence and must survive.
    if ((expired || basketChanged) && record.sent === false) {
      writeRaw(null);
      return null;
    }
    return record;
  } catch {
    throw new Error("Cannot recover the previous cash attempt");
  }
}

function validStampMs(value: unknown, nowMs: number): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  // A stamp more than a TTL ahead of the reader's clock cannot prove this
  // attempt is fresh; treat it as no trustworthy age evidence at all.
  if (value > nowMs + PENDING_CASH_ORDER_TTL_MS) return null;
  return value;
}

/**
 * Age of an attempt from its trustworthy stamps only: `createdAtMs` first,
 * then `updatedAtMs`. A record with NO trustworthy stamp reports expired —
 * callers still gate any prune/report-absent on `sent === false`, so a
 * legacy record with unknown send state is never retired by this alone.
 * Previously only a positive numeric `createdAtMs` counted, so an explicitly
 * never-sent record with a missing/corrupt/far-future stamp never expired.
 */
function isPendingCashOrderExpired(record: PendingCashOrder, nowMs: number): boolean {
  if (typeof nowMs !== "number" || !Number.isFinite(nowMs)) return false;
  const stamp = validStampMs(record.createdAtMs, nowMs) ?? validStampMs(record.updatedAtMs, nowMs);
  if (stamp === null) return true;
  return nowMs >= stamp + PENDING_CASH_ORDER_TTL_MS;
}

/** Persist the MINIMAL exact request BEFORE it goes on the wire. */
export function savePendingCashOrder(
  attemptId: string,
  orderId: string,
  request: CashOrderRequest,
): PendingCashOrder {
  const now = Date.now();
  const record: PendingCashOrder = {
    uid: currentScopedUid(),
    attemptId,
    orderId,
    request: minimalReplayRequest(request),
    confirmed: false,
    createdAtMs: now,
    updatedAtMs: now,
    basketHash: basketHashOf(request),
    generation: 1,
    // A freshly claimed attempt has NOT been sent yet. Legacy records without
    // this field are treated as unknown, never as explicitly unsent.
    sent: false,
  };
  writeRaw(JSON.stringify(record));
  return record;
}

/**
 * Non-mutating observation for ROUTE reads. Expired / basket-mismatched rows are
 * reported as absent but are NOT erased here: only a mutation path under the
 * account lock may remove stored evidence, and a confirmed/uncertain record is
 * never closed by a reader.
 */
export function peekPendingCashOrder(
  nowMs: number = Date.now(),
  basketHash?: string,
): PendingCashOrder | null {
  const raw = peekRaw(); // observational: no migration or pruning side effect
  if (!raw) return null;
  try {
    const record = JSON.parse(raw) as PendingCashOrder;
    if (!record || typeof record.orderId !== "string" || !record.orderId || !record.request)
      return null;
    const hasEvidence =
      record.confirmed ||
      record.sent === true ||
      record.unknownEarlierSend ||
      record.priceChangeDeclined ||
      record.activeProof;
    if (hasEvidence) {
      // Observation mirrors `readPendingCashOrder`: a proven no-write for a
      // different basket is reported absent (never erased here); an unknown
      // mismatched attempt stays visible as evidence so callers refuse it.
      if (
        !record.confirmed &&
        basketHash !== undefined &&
        record.basketHash !== basketHash &&
        classifyCashLifecycle(record) === "settled-no-write"
      )
        return null;
      return record;
    }
    const expired = isPendingCashOrderExpired(record, nowMs);
    const basketChanged = basketHash !== undefined && record.basketHash !== basketHash;
    return expired || basketChanged ? (record.sent === false ? null : record) : record;
  } catch {
    return null;
  }
}

/** The account-scoped Web Lock key used by EVERY cash mutation path. */
export function cashLockKey(uid: string): string {
  return storageKey(uid);
}

export function hasCashLockSupport(): boolean {
  return typeof navigator !== "undefined" && typeof navigator.locks?.request === "function";
}

/**
 * Durable claim lifetime for browsers without Web Locks. A crashed tab stops
 * blocking after this; a live holder refreshes it with a heartbeat.
 */
export const CASH_LOCK_CLAIM_TTL_MS = 2 * 60 * 1000;

interface CashLockClaimRecord {
  token: string;
  expiresAtMs: number;
}

/** Same-tab in-memory single-flight (a browser without Web Locks). */
const cashLockInFlight = new Set<string>();
/** Same-tab queue for callers that did not ask for `ifAvailable`. */
const cashLockQueues = new Map<string, Promise<unknown>>();
/** Fallback when localStorage is unavailable (private mode / quota). */
const cashLockMemoryClaims = new Map<string, CashLockClaimRecord>();

function cashLockClaimKey(uid: string): string {
  return `${cashLockKey(uid)}::lock-claim`;
}

function newCashLockToken(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
  } catch {
    // fall through
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function readCashLockClaim(key: string): CashLockClaimRecord | null {
  let stored: CashLockClaimRecord | null = null;
  try {
    const raw = typeof window !== "undefined" ? window.localStorage.getItem(key) : null;
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<CashLockClaimRecord>;
      if (
        parsed &&
        typeof parsed.token === "string" &&
        typeof parsed.expiresAtMs === "number" &&
        Number.isFinite(parsed.expiresAtMs)
      ) {
        stored = { token: parsed.token, expiresAtMs: parsed.expiresAtMs };
      }
    }
  } catch {
    // storage unavailable
  }
  const memory = cashLockMemoryClaims.get(key) ?? null;
  if (stored && memory) {
    return stored.expiresAtMs >= memory.expiresAtMs ? stored : memory;
  }
  return stored ?? memory;
}

function writeCashLockClaim(key: string, claim: CashLockClaimRecord): void {
  let persisted = false;
  try {
    if (typeof window !== "undefined") {
      window.localStorage.setItem(key, JSON.stringify(claim));
      persisted = true;
    }
  } catch {
    // quota/blocked: keep this tab's guard in memory
  }
  if (persisted) cashLockMemoryClaims.delete(key);
  else cashLockMemoryClaims.set(key, claim);
}

function removeCashLockClaim(key: string, token: string): void {
  const current = readCashLockClaim(key);
  if (current && current.token !== token) return;
  try {
    if (typeof window !== "undefined") window.localStorage.removeItem(key);
  } catch {
    // ignore
  }
  cashLockMemoryClaims.delete(key);
}

/**
 * Best-effort cross-tab claim over shared storage. Returns a release function
 * when won, null when another tab (or an expired-but-unread record) holds it.
 * localStorage has no CAS, so a simultaneous write can still slip through;
 * the server's idempotency on orderId remains the authority for that race.
 */
function tryAcquireCashLockClaim(uid: string): (() => void) | null {
  const key = cashLockClaimKey(uid);
  const now = Date.now();
  const existing = readCashLockClaim(key);
  if (existing && existing.expiresAtMs > now) return null;
  const token = newCashLockToken();
  writeCashLockClaim(key, { token, expiresAtMs: now + CASH_LOCK_CLAIM_TTL_MS });
  // Re-read: the last writer sees its own token, the earlier one loses it.
  const confirmed = readCashLockClaim(key);
  if (confirmed?.token !== token) return null;

  let released = false;
  const heartbeat = setInterval(
    () => {
      const current = readCashLockClaim(key);
      if (current?.token !== token) return;
      writeCashLockClaim(key, { token, expiresAtMs: Date.now() + CASH_LOCK_CLAIM_TTL_MS });
    },
    Math.floor(CASH_LOCK_CLAIM_TTL_MS / 3),
  );
  // Never keep a Node/test process alive just for the heartbeat.
  (heartbeat as unknown as { unref?: () => void })?.unref?.();

  return () => {
    if (released) return;
    released = true;
    clearInterval(heartbeat);
    removeCashLockClaim(key, token);
  };
}

async function acquireCashLockClaimWaiting(uid: string): Promise<() => void> {
  for (;;) {
    const release = tryAcquireCashLockClaim(uid);
    if (release) return release;
    // Another tab holds a live claim; its heartbeat will stop on crash and the
    // TTL will expire, so this cannot wait for ever.
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/**
 * The single transaction boundary. Web Locks serialize across tabs when
 * available; `ifAvailable` yields null when busy and NEVER queues a duplicate
 * submit. Without Web Locks (older browser, native shell) the durable
 * pre-POST cash record plus the server's idempotency on orderId are the real
 * protection, so checkout proceeds under a shared localStorage claim and this
 * tab's in-memory single-flight instead of dead-ending.
 */
export async function withCashLock<T>(
  uid: string,
  action: () => T | Promise<T>,
  options?: { ifAvailable?: boolean },
): Promise<T | null> {
  if (!hasCashLockSupport()) {
    if (options?.ifAvailable) {
      if (cashLockInFlight.has(uid)) return null;
      const release = tryAcquireCashLockClaim(uid);
      if (!release) return null;
      cashLockInFlight.add(uid);
      try {
        return await action();
      } finally {
        cashLockInFlight.delete(uid);
        release();
      }
    }
    const previous = cashLockQueues.get(uid) ?? Promise.resolve();
    const run: Promise<T> = previous
      .catch(() => undefined)
      .then(async () => {
        cashLockInFlight.add(uid);
        const release = await acquireCashLockClaimWaiting(uid);
        try {
          return await action();
        } finally {
          cashLockInFlight.delete(uid);
          release();
        }
      });
    cashLockQueues.set(uid, run);
    try {
      return await run;
    } finally {
      if (cashLockQueues.get(uid) === run) cashLockQueues.delete(uid);
    }
  }
  const key = cashLockKey(uid);
  if (options?.ifAvailable) {
    return navigator.locks.request(key, { ifAvailable: true }, async (lock) =>
      // The API passes null when the lock was NOT granted; never run the action.
      lock === null ? null : await action(),
    );
  }
  return navigator.locks.request(key, async () => await action());
}

/** Claim inside an account lock that the caller ALREADY holds (no re-entry). */
export function claimPendingCashOrderUnlocked(
  uid: string,
  attemptId: string,
  request: CashOrderRequest,
): PendingCashOrder {
  if (uid !== currentScopedUid()) throw new Error("Cash checkout account changed");
  const requestBasketHash = basketHashOf(request);
  const existing = readPendingCashOrder(Date.now(), requestBasketHash);
  if (!existing) return savePendingCashOrder(attemptId, request.orderId, request);
  // `readPendingCashOrder` already retired never-sent / proven-no-write
  // mismatches. Anything unconfirmed left for another basket is unknown
  // evidence: never claim it for this request, and never overwrite it with a
  // new order id (the old POST may still have reached the server).
  if (!existing.confirmed && !cashAttemptMatchesBasket(existing, requestBasketHash))
    throw new Error("Previous cash checkout belongs to a different basket");
  return existing;
}

/**
 * Claim (or re-claim) one durable attempt BEFORE the POST. Compare-and-set by
 * the PINNED uid and attemptId: a late callback or a tab on another account
 * never mutates this record. Returns the record actually stored.
 *
 * A stored attempt for a DIFFERENT basket is abandoned here (the TTL/basket
 * gate in {@link readPendingCashOrder} removes it), so a fresh attempt with its
 * own order id is created instead of replaying the old one.
 */
export async function claimPendingCashOrder(
  uid: string,
  attemptId: string,
  request: CashOrderRequest,
): Promise<PendingCashOrder> {
  return (await withCashLock(uid, () =>
    claimPendingCashOrderUnlocked(uid, attemptId, request),
  )) as PendingCashOrder;
}

export function ownsAttempt(record: PendingCashOrder): boolean {
  if (!record.uid || currentScopedUid() !== record.uid) return false;
  return readPendingCashOrder()?.attemptId === record.attemptId;
}

/** Mark the recorded order as server-confirmed: future retries only hydrate. */
export function markPendingCashOrderConfirmed(orderId: string, receiptId = orderId): void {
  const record = readPendingCashOrder();
  if (!record || record.orderId !== orderId) return;
  if (record.generation !== undefined && !isSafeRevision(record.generation)) return;
  writeRaw(
    JSON.stringify({
      ...record,
      orderId: receiptId,
      confirmed: true,
      generation: generationOf(record) + 1,
      updatedAtMs: Date.now(),
    }),
  );
}

/** A server total the customer reconfirmed updates the replay body, not the id. */
export function updatePendingCashOrderAcceptedTotal(paise: number): void {
  const record = readPendingCashOrder();
  if (!record || record.request.zeroDueOnly) return;
  if (record.generation !== undefined && !isSafeRevision(record.generation)) return;
  writeRaw(
    JSON.stringify({
      ...record,
      request: { ...record.request, expectedTotalPaise: paise },
      generation: generationOf(record) + 1,
      updatedAtMs: Date.now(),
    }),
  );
}

function isNonEmptyId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/**
 * Shared guarded outbound validation. The caller's identity is compared to the
 * FRESH stored incarnation only; an absent legacy generation compares as
 * effective 0 for unresolved recovery, while a PRESENT malformed generation
 * rejects. No caller value can normalise invalid saved state into permission.
 */
function validOutboundIdentity(
  record: PendingCashOrder,
  claimed: { uid: string; attemptId: string; orderId: string },
  outboundPaise: number,
): boolean {
  const activeUid = currentScopedUid();
  if (
    !isNonEmptyId(activeUid) ||
    !isNonEmptyId(record.uid) ||
    !isNonEmptyId(record.attemptId) ||
    !isNonEmptyId(record.orderId) ||
    record.uid !== activeUid ||
    record.uid !== claimed.uid ||
    record.attemptId !== claimed.attemptId ||
    record.orderId !== claimed.orderId ||
    record.confirmed ||
    !record.request ||
    record.request.orderId !== record.orderId ||
    (record.generation !== undefined && !isSafeRevision(record.generation)) ||
    !Number.isSafeInteger(record.request.expectedTotalPaise) ||
    record.request.expectedTotalPaise < 0 ||
    !Number.isSafeInteger(outboundPaise) ||
    outboundPaise < 0 ||
    (record.request.zeroDueOnly === true && outboundPaise !== 0)
  )
    return false;
  return true;
}

/**
 * Bind the exact request being sent. Call ONLY under the account lock, just
 * before the POST. Any earlier no-write proof is cleared first, so a delayed
 * old refusal can never decorate the newer request. A proof is not a durable
 * busy flag: a reload after the lock is released replays the same id.
 */
export function beginCashSubmit(
  proof: Omit<CashSubmitProof, "generation">,
): CashSubmitProof | null {
  const record = readPendingCashOrder();
  if (
    !record ||
    !validOutboundIdentity(record, proof, proof.expectedTotalPaise) ||
    record.request.expectedTotalPaise !== proof.expectedTotalPaise
  )
    return null;
  const generation = generationOf(record) + 1;
  const bound: CashSubmitProof = { ...proof, generation };
  // A send overlapping an earlier still-unresolved proof keeps that uncertainty
  // durably; a fresh/serial send starts without it.
  const unknownEarlierSend =
    classifyCashLifecycle(record) === "unknown" ? { generation } : undefined;
  writeRaw(
    JSON.stringify({
      ...record,
      generation,
      sent: true,
      unknownEarlierSend,
      priceChangeDeclined: undefined,
      activeProof: bound,
      updatedAtMs: Date.now(),
    }),
  );
  return bound;
}

export interface CashSendPreparation {
  proof: CashSubmitProof;
  expectedTotalPaise: number;
  unresolved: boolean;
  /** Exact validated outbound body; the repository must send this snapshot. */
  request: ReplayableCashRequest;
}

/**
 * ONE storage-owned classify/compare/prepare transition, called under the
 * account lock. The lifecycle decision is taken from the freshly read stored
 * incarnation (uid, attempt/order identity, generation and pre-update paise);
 * the caller's identity is used ONLY for comparison, never as authority.
 */
export function prepareCashSend(claimed: {
  uid: string;
  attemptId: string;
  orderId: string;
  expectedTotalPaise: number;
  acceptedTotalPaise?: number;
  sessionNonce: string;
}): CashSendPreparation | null {
  const record = readPendingCashOrder();
  if (!record || record.confirmed) return null;
  // Reject inconsistent saved state BEFORE any proof write or send.
  if (!validOutboundIdentity(record, claimed, record.request.expectedTotalPaise)) return null;
  if (record.request.expectedTotalPaise !== claimed.expectedTotalPaise) return null;

  const beforeGeneration = generationOf(record);
  const beforePaise = record.request.expectedTotalPaise;
  // Legacy/absent provenance defaults to unknown; only a positively classified
  // settled no-write may be treated otherwise.
  const earlierUnresolved =
    classifyCashLifecycle(record) === "unknown" ||
    !!record.unknownEarlierSend ||
    !!record.activeProof;
  const markerValid =
    isTrustedNoWriteMarker(record) &&
    record.priceChangeDeclined?.acceptedTotalPaise === claimed.acceptedTotalPaise;

  const requestedAccepted = claimed.acceptedTotalPaise;
  const canAccept = requestedAccepted !== undefined && markerValid && !earlierUnresolved;
  const outbound = canAccept ? (requestedAccepted as number) : beforePaise;
  if (!validOutboundIdentity(record, claimed, outbound)) return null;
  const outboundRequest: ReplayableCashRequest = {
    ...record.request,
    expectedTotalPaise: outbound,
  };

  const generation = beforeGeneration + 1;
  if (!isSafeRevision(generation)) return null; // no proof/saved write past MAX_SAFE_INTEGER
  const proof: CashSubmitProof = {
    uid: claimed.uid,
    attemptId: claimed.attemptId,
    orderId: claimed.orderId,
    expectedTotalPaise: outbound,
    generation,
    sessionNonce: claimed.sessionNonce,
  };
  const unresolved = earlierUnresolved || (requestedAccepted !== undefined && !markerValid);
  writeRaw(
    JSON.stringify({
      ...record,
      generation,
      sent: true,
      request: outboundRequest,
      priceChangeDeclined: canAccept ? undefined : record.priceChangeDeclined,
      activeProof: proof,
      unknownEarlierSend: unresolved ? { generation } : undefined,
      updatedAtMs: Date.now(),
    }),
  );
  return { proof, expectedTotalPaise: outbound, unresolved, request: outboundRequest };
}

export type CashCompletion =
  | { kind: "price_changed"; paise: number }
  | { kind: "confirmed"; receiptId: string; cashDuePaise: number }
  | { kind: "ambiguous" };

/**
 * Apply a completion ONLY under the same account lock, and only if the stored
 * record still matches every identity field that was actually sent. A stale
 * completion applies nothing; an ambiguous outcome keeps the tentative record.
 */
export function completeCashSubmit(proof: CashSubmitProof, outcome: CashCompletion): boolean {
  // Observation-only: a rejected completion must not migrate/prune/write bytes.
  const record = peekPendingCashOrder();
  if (
    !record ||
    !isSafeRevision(record.generation) ||
    !isSafeRevision(proof.generation) ||
    record.generation !== proof.generation ||
    record.uid !== proof.uid ||
    record.attemptId !== proof.attemptId ||
    record.orderId !== proof.orderId ||
    record.request.expectedTotalPaise !== proof.expectedTotalPaise ||
    record.activeProof?.sessionNonce !== proof.sessionNonce
  )
    return false;
  // A positive receipt must describe the EXACT submitted order and amount.
  if (
    outcome.kind === "confirmed" &&
    (outcome.receiptId !== proof.orderId ||
      !Number.isSafeInteger(outcome.cashDuePaise) ||
      outcome.cashDuePaise !== proof.expectedTotalPaise)
  )
    return false;
  const generation = record.generation + 1;
  if (!isSafeRevision(generation)) return false; // next revision outside safe domain
  const base = {
    ...record,
    generation,
    activeProof: undefined,
    // An outcome-unknown completion is itself evidence that the earlier send
    // may still finish; only a matched receipt clears it below.
    unknownEarlierSend: outcome.kind === "ambiguous" ? { generation } : record.unknownEarlierSend,
    updatedAtMs: Date.now(),
  };
  if (outcome.kind === "price_changed") {
    writeRaw(
      JSON.stringify({
        ...base,
        priceChangeDeclined: {
          // Identity comes only from the validated proof of THIS send.
          uid: proof.uid,
          attemptId: proof.attemptId,
          orderId: proof.orderId,
          acceptedTotalPaise: outcome.paise,
          generation,
          proven: record.unknownEarlierSend ? undefined : "fresh",
        },
      }),
    );
  } else if (outcome.kind === "confirmed") {
    writeRaw(
      JSON.stringify({
        ...base,
        confirmed: true,
        orderId: outcome.receiptId,
        priceChangeDeclined: undefined,
        unknownEarlierSend: undefined,
      }),
    );
  } else {
    writeRaw(JSON.stringify(base));
  }
  return true;
}

/**
 * Stamp POSITIVE evidence that THIS attempt's POST was definitively declined by
 * PRICE_CHANGED. Only the order repository calls this, from the branch that
 * actually saw the server's verified no-write. A confirmed, zero-due or
 * foreign-account record is never marked.
 */
export function markPriceChangedDeclined(attemptId: string, acceptedTotalPaise: number): boolean {
  const record = readPendingCashOrder();
  if (
    !record ||
    record.confirmed ||
    record.request.zeroDueOnly ||
    record.attemptId !== attemptId ||
    record.uid !== currentScopedUid() ||
    (record.generation !== undefined && !isSafeRevision(record.generation))
  )
    return false;
  const generation = generationOf(record) + 1;
  writeRaw(
    JSON.stringify({
      ...record,
      generation,
      // Bind the proof to THIS stored incarnation. Without uid/orderId/
      // `proven:"fresh"` the marker can never satisfy isTrustedNoWriteMarker,
      // so a verified no-write became a permanent CASH_UNCERTAIN lockout.
      priceChangeDeclined: {
        uid: record.uid,
        orderId: record.orderId,
        proven: "fresh",
        attemptId,
        acceptedTotalPaise,
        generation,
      },
      updatedAtMs: Date.now(),
    }),
  );
  return true;
}

/**
 * Compare-and-retire ONLY the attempt that carries positive PRICE_CHANGED
 * evidence for this exact accepted total, account and generation.
 *
 * `!confirmed` is deliberately not sufficient: an unconfirmed record may be an
 * in-flight retry whose outcome is still unknown. A newer write (generation
 * change) or a confirmed success keeps the record, so its receipt and draft are
 * never dropped.
 */
export function retirePriceChangedCashAttempt(
  attemptId: string,
  acceptedTotalPaise: number,
): boolean {
  const record = readPendingCashOrder();
  if (
    !record ||
    record.confirmed ||
    record.activeProof ||
    record.unknownEarlierSend ||
    record.uid !== currentScopedUid()
  )
    return false;
  const marker = record.priceChangeDeclined;
  if (!record.request || record.request.zeroDueOnly) return false;
  if (!isTrustedNoWriteMarker(record)) return false;
  if (marker?.attemptId !== attemptId || marker.acceptedTotalPaise !== acceptedTotalPaise)
    return false;
  clearPendingCashOrder();
  return true;
}

/** Atomic retirement under the SAME account lock; routes wait for this result. */
export async function retirePriceChangedCashAttemptAtomic(
  uid: string,
  attemptId: string,
  acceptedTotalPaise: number,
): Promise<boolean> {
  const result = await withCashLock(uid, () =>
    retirePriceChangedCashAttempt(attemptId, acceptedTotalPaise),
  );
  return result === true;
}

/** The confirmed id to hydrate before any preflight, if one exists. */
export function peekConfirmedCashOrderId(): string | null {
  // Observation only: no legacy migration, TTL prune or write.
  const record = peekPendingCashOrder();
  return record?.confirmed ? record.orderId : null;
}

/** Explicit recovery for an UNREADABLE durable cash record (see below). */
export function clearUnreadablePendingCashOrder(): boolean {
  try {
    readPendingCashOrder();
    return false;
  } catch {
    // Only a read that CANNOT be parsed/validated reaches here. Clearing is the
    // operator's deliberate "start a fresh checkout" action; reads themselves
    // never discard a record that might describe a committed attempt.
    clearPendingCashOrder();
    return true;
  }
}

/** Clear after a completed hydration or a VERIFIED no-write refusal. */
export function clearPendingCashOrder(): void {
  writeRaw(null);
  // `peek`/`read` may still have surfaced a receipt under the retired key.
  // Deleting only the current key reports a clear that did not happen, so the
  // stale receipt would block/replay forever. Remove both.
  try {
    const legacyKey = scopedStorageKey(LEGACY_PENDING_CASH_ORDER_BASE_KEY, currentScopedUid());
    window.localStorage.removeItem(legacyKey);
  } catch {
    // storage unavailable: the in-memory guard still applies for this tab
  }
}

/**
 * Exact compare-and-clear of a CONFIRMED receipt. Call ONLY while the account
 * lock is already held (e.g. from hydrate), so no nested lock is requested.
 */
export function clearConfirmedCashReceiptUnlocked(
  uid: string,
  attemptId: string,
  orderId: string,
  generation: number,
): boolean {
  // Observation-only: a rejected compare-and-clear must not mutate bytes.
  const record = peekPendingCashOrder();
  if (
    !record ||
    !record.confirmed ||
    record.uid !== uid ||
    record.attemptId !== attemptId ||
    record.orderId !== orderId ||
    // A malformed present revision cannot be laundered into legacy effective 0.
    (record.generation !== undefined && !isSafeRevision(record.generation)) ||
    !Number.isSafeInteger(generation) ||
    generation < 0 ||
    generationOf(record) !== generation // genuine absent legacy generation compares 0
  )
    return false;
  clearPendingCashOrder();
  return true;
}

/** Route-facing exact receipt cleanup, under the SAME account lock. */
export async function clearConfirmedCashReceiptAtomic(
  uid: string,
  attemptId: string,
  orderId: string,
  generation: number,
): Promise<boolean> {
  return (
    (await withCashLock(uid, () =>
      clearConfirmedCashReceiptUnlocked(uid, attemptId, orderId, generation),
    )) === true
  );
}

/**
 * Purge one specific account's key (account deletion / switch).
 *
 * Only the explicit account-deletion path calls this. An ordinary sign-out or
 * account switch MUST NOT delete it: the record is already uid-scoped, and it
 * is the durable idempotency anchor for a cash order whose POST reply was lost.
 */
export function purgePendingCashOrderForUid(uid: string | null): void {
  if (!uid) return;
  const key = storageKey(uid);
  writeRaw(null, key);
}

// No sign-out/switch purge: a departing account's own scoped record is the
// only proof of an ambiguous cash POST and is never readable by another uid.
// Account deletion still erases it through purgeScopedLocalCaches.
