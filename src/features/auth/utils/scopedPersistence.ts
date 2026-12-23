/**
 * Per-user persistence scoping — Loop 36/120 pattern, generalized from
 * addressStore so every user-owned persisted store shares ONE key scheme
 * and ONE re-scope discipline instead of four hand-rolled copies.
 *
 * Privacy invariant (finding 6): two signed-in accounts on the same device
 * must never read each other's persisted orders / notifications / checkout
 * notes / loyalty cache. Writes are ALWAYS scoped to the current uid; guests
 * (uid null) keep the legacy unscoped key. Reads are STRICTLY scoped by
 * default — a signed-in user never falls back to the legacy key, which may
 * hold another account's pre-scoping data (that fallback is the leak this
 * module exists to close). `legacyFallbackRead` opts a store back into the
 * addressStore handoff read (legacy key consulted only when the signed-in
 * scope is EMPTY) for data a guest legitimately enters before signing in
 * mid-flow — use it only where that handoff is a documented behaviour.
 *
 * Auth coupling is INJECTED (configureAuthUidSource), not imported:
 * authStore's import graph reaches notificationsStore (authStore →
 * notificationsService → pushNotifications → notificationsStore), so a
 * static import of authStore from this leaf module would be a cycle whose
 * named binding can be captured before authStore finishes evaluating.
 * authStore registers itself once, after its store is created.
 */

// The DPDP consent queue's import-free storage leaf (key + stored shape only).
// Erasing an account must drop its queued consent entries too; that module
// imports nothing, so this edge cannot create the cycle described above.
import {
  hasConsentQueueEntriesForUid,
  purgeConsentQueueForUid,
} from "@/features/settings/services/consentQueueStorage";
// Cart owner leaf: the cart is ONE bare key, so the sweep attributes it by the
// persisted authoring uid instead of a key suffix (leaf module, no cycle).
import { CART_STORAGE_KEY, readCartOwner } from "@/features/cart/state/cartPersistence";

/** `key::uid` for signed-in users; guests (uid null) keep the legacy key. */
export const scopedStorageKey = (key: string, uid?: string | null): string =>
  uid ? `${key}::${uid}` : key;

export interface AuthUidSource {
  /** Current signed-in uid (guest = null). Read lazily — never cached. */
  getUid: () => string | null | undefined;
  /** Subscribe to auth-state snapshots (zustand `useAuthStore.subscribe`). */
  subscribe: (listener: (state: { user?: { id?: string } | null }) => void) => () => void;
}

let uidSource: AuthUidSource | null = null;
const uidListeners = new Set<(uid: string | null) => void>();
let lastEmittedUid: string | null | undefined = undefined;

/**
 * Installs the auth uid source and emits the current uid to every
 * already-registered listener (lazy-chunk case: a store module can load
 * after login already completed, so no uid *change* ever fires for it).
 * Idempotent per source object; called by authStore at module init.
 */
export function configureAuthUidSource(source: AuthUidSource): void {
  // Boot-time retry of any interrupted account-erasure purge (marker-first
  // discipline in purgeScopedLocalCaches); a no-op when no marker is pending.
  retryPendingPurge();
  uidSource = source;
  source.subscribe((s) => {
    const uid = s?.user?.id ?? null;
    if (uid === lastEmittedUid) return;
    lastEmittedUid = uid;
    emitUid(uid);
  });
  const initial = source.getUid() ?? null;
  if (initial !== lastEmittedUid) {
    lastEmittedUid = initial;
    emitUid(initial);
  }
}

/**
 * One store's re-scope handler throwing (quota during its read-back write, a
 * parse error) must never stop the REST of the registered stores from
 * re-scoping: the previous account's in-memory orders/notifications would
 * otherwise stay visible after an account switch.
 */
function emitUid(uid: string | null): void {
  for (const listener of uidListeners) {
    try {
      listener(uid);
    } catch (err) {
      console.warn("[Scoped Persistence] uid listener failed:", err);
    }
  }
}

/** Current signed-in uid (guest = null) once authStore registered; null before. */
export const currentScopedUid = (): string | null => uidSource?.getUid() ?? null;

/**
 * Runs `handler` whenever the signed-in uid CHANGES (login, logout,
 * account switch), and immediately with the current uid when one is already
 * known (the lazy-chunk case above). Registration order is irrelevant: if
 * the source configures later, the initial emit reaches this listener then.
 */
export function onAuthUidChange(handler: (uid: string | null) => void): () => void {
  uidListeners.add(handler);
  if (uidSource && lastEmittedUid !== undefined) handler(lastEmittedUid);
  return () => {
    uidListeners.delete(handler);
  };
}

export interface ScopedStorageOptions {
  /**
   * Consult the legacy unscoped key when a signed-in scope has no entry.
   * Only for documented guest→login handoffs (e.g. checkout notes entered
   * before a mid-flow sign-in). Default false — strict scoping.
   */
  legacyFallbackRead?: boolean;
}

/**
 * Wraps a Storage so every op resolves the key against the CURRENT uid at
 * call time. Privacy holds for WRITES (always scoped — never leak one
 * device user's rows into another scope).
 */
export function scopedNamespacedStorage(
  base: Storage,
  options: ScopedStorageOptions = {},
): Storage {
  const scopedKey = (key: string) => scopedStorageKey(key, currentScopedUid());
  // Fencing for enumeration: a signed-in scope owns exactly its rows in
  // every suffix form writers have used (`::uid`, `:uid`, `.uid`, `;uid`);
  // matching only `::uid` leaked the dot/colon/semicolon rows of other
  // accounts into this scope's clear/enumeration. The guest scope owns
  // rows no writer scoped. The pending-purge marker is device-level
  // bookkeeping, never part of a guest clear/enumeration.
  const isCurrentScopeKey = (rawKey: string, uid: string | null): boolean => {
    if (rawKey === PENDING_PURGE_STORAGE_KEY) return false;
    if (uid) {
      return (
        rawKey.endsWith(`::${uid}`) ||
        rawKey.endsWith(`:${uid}`) ||
        rawKey.endsWith(`.${uid}`) ||
        rawKey.endsWith(`;${uid}`)
      );
    }
    if (rawKey.includes("::")) return false;
    if (/[:;][^:;]+$/.test(rawKey)) return false;
    return !isDotScopedKey(rawKey);
  };
  const currentScopeKeys = (uid: string | null): string[] => {
    const keys: string[] = [];
    try {
      for (let i = 0; i < base.length; i++) {
        const rawKey = base.key(i);
        if (rawKey !== null && isCurrentScopeKey(rawKey, uid)) keys.push(rawKey);
      }
    } catch {
      // Unreadable base storage: report the keys collected so far rather
      // than leaking another scope's rows to compensate.
    }
    return keys;
  };
  return {
    getItem: (key: string) => {
      const scoped = scopedKey(key);
      const hit = base.getItem(scoped);
      if (hit !== null || scoped === key || !options.legacyFallbackRead) return hit;
      const legacy = base.getItem(key);
      if (legacy !== null) {
        // One-time guest→login handoff (mirrors pendingCashOrder's legacy
        // migration): consume the legacy row once handed to this scope, or
        // the same guest-entered value is re-handed to every later
        // signed-in account — and back to guest — on this device. Callers
        // write the handed-off value back under the scoped key.
        try {
          base.removeItem(key);
        } catch {
          // Best-effort consume; the scoped write-back supersedes the row.
        }
      }
      return legacy;
    },
    setItem: (key: string, value: string) => base.setItem(scopedKey(key), value),
    removeItem: (key: string) => base.removeItem(scopedKey(key)),
    // Scoped clear: wipe ONLY the current uid's rows. Delegating to
    // base.clear() destroyed every other account's scopes and unrelated
    // device keys (device token, consent) through this wrapper.
    clear: () => {
      for (const rawKey of currentScopeKeys(currentScopedUid())) {
        try {
          base.removeItem(rawKey);
        } catch {
          // Best-effort per key; one frozen row must not strand the rest.
        }
      }
    },
    get length() {
      return currentScopeKeys(currentScopedUid()).length;
    },
    key: (index: number) => currentScopeKeys(currentScopedUid())[index] ?? null,
  };
}

/**
 * Persisted caches that hold user-owned data under `key::uid`.
 *
 * DPDP erasure: after an account is deleted the uid is gone forever, so its
 * scoped rows must not linger on the device. Normal logout deliberately KEEPS
 * them (a returning customer finds their addresses/cart again); only the
 * deletion path purges. Kept as an explicit list — a typo here fails a test
 * (tests/local-cache-purge.test.ts) rather than silently leaving PII behind.
 */
export const USER_SCOPED_CACHE_KEYS = [
  "burg.addresses", // saved delivery addresses
  "burg.orders", // order history cache (order ids, addresses, totals)
  "burg.favorites.local", // favourite items
  "burg.notifications", // in-app notification tray (bodies may carry order detail)
  "burgonomics.loyalty.v1", // retired loyalty-balance cache; retained ONLY so account deletion erases it
  "burg.cart", // cart lines
  "burg.checkout", // checkout notes / fulfilment draft
  "burgonomics.pendingCashOrder.v1", // M4 replay intent; may carry an order id (privacy)
  ["burg", "pendingCashOrder", "v1"].join("."), // retired key, until one-time migration/erasure
  "burg.cached_coords", // precise GPS fix (per-uid scope; anonymous base purged on identity boundaries)
  "burgonomics_customer_tickets", // free-text support tickets (phone/address/order detail)
  "burg.pendingOnlineDraft.v1", // online-checkout replay intent (order/store/address ids)
  "burg.notifPrefs.v1", // per-account notification consent (dot-scoped: `.uid`)
  "burgonomics:payment_reconciliation", // payment reconciliation guard (colon-scoped: `:uid`)
  "burgonomics:payment_gateway_return", // pending gateway return (colon-scoped: `:uid`)
  "burg.search", // recent-search terms (scoped `burg.search::<uid>`)
  "burgonomics.ratings", // per-order rating cache (`burgonomics.ratings.<orderId>::<uid>`)
  "burgonomics.payment_verify_claim.v1", // verify-claim guard: keys are `${base}:${uid}:${scope}` (prefix-swept below)
  "burgonomics.cashBasketPlaced.v1", // cash basket marker: a basket already ordered for cash (blocks a second tab)
] as const;

/**
 * Device-level PII that carries NO uid in its key, so the `<base>::<uid>` sweep
 * can never reach it: the profile cache is the single key `burg.profile`
 * (name/phone/email/DOB). It used to survive an account erasure until the later
 * logout cleared it - a crash (or a refused storage write) between the
 * confirmed deletion and that logout left the deleted account's profile on
 * disk. These are removed on EVERY erasure pass and included in the
 * "nothing remains" verification.
 */
export const DEVICE_PII_CACHE_KEYS = ["burg.profile"] as const;

function removeDevicePiiKeys(): string[] {
  const removed: string[] = [];
  for (const key of DEVICE_PII_CACHE_KEYS) {
    try {
      if (window.localStorage.getItem(key) === null) continue;
      window.localStorage.removeItem(key);
      removed.push(key);
    } catch {
      // Unreadable storage: the pending-purge marker keeps the uid queued.
    }
  }
  return removed;
}

function hasRemainingDevicePii(): boolean {
  try {
    return DEVICE_PII_CACHE_KEYS.some((key) => window.localStorage.getItem(key) !== null);
  } catch {
    return true;
  }
}

/**
 * Dot-suffix scoping is ambiguous generically — most bases contain dots
 * (`burg.demo` is a guest row, `burg.demo.<uid>` is not). A dot row is
 * treated as signed-in when its prefix is a registered scoped base
 * (`burg.notifPrefs.v1.<uid>`, `burgonomics_customer_tickets.<uid>`), or
 * when it carries a segment beyond an already-dotted base
 * (`burg.demo.<uid>`). One-dot guest rows (`burg.demo`, `burg.cart`)
 * stay guest-owned.
 */
function isDotScopedKey(rawKey: string): boolean {
  for (const base of USER_SCOPED_CACHE_KEYS) {
    if (rawKey.startsWith(`${base}.`) && rawKey.length > base.length + 1) return true;
  }
  return /\.[^.:;]+\.[^.:;]+$/.test(rawKey);
}

/**
 * Pending-purge marker: written BEFORE any erasure purge runs, cleared only
 * once storage verifies no scoped row for that uid survives. If the app dies
 * (or a remove fails) mid-purge, the marker is retried at next boot instead
 * of silently leaving the deleted account's rows behind.
 */
export const PENDING_PURGE_STORAGE_KEY = "burg.pendingPurge.v1"; // gitleaks:allow

export interface PendingPurgeRecord {
  uids: string[];
  requestedAt: number;
}

export function readPendingPurge(): PendingPurgeRecord | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(PENDING_PURGE_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "string" && parsed) return { uids: [parsed], requestedAt: 0 };
    if (!parsed || typeof parsed !== "object") return null;
    const record = parsed as { uids?: unknown; uid?: unknown; requestedAt?: unknown };
    const uids: string[] = [];
    if (Array.isArray(record.uids)) {
      for (const uid of record.uids) if (typeof uid === "string" && uid) uids.push(uid);
    }
    if (typeof record.uid === "string" && record.uid && !uids.includes(record.uid)) {
      uids.push(record.uid);
    }
    if (uids.length === 0) return null;
    return {
      uids,
      requestedAt: typeof record.requestedAt === "number" ? record.requestedAt : 0,
    };
  } catch {
    return null;
  }
}

/** Records `uid` for erasure retry (merging with any marker already present). */
export function writePendingPurge(uid: string | null | undefined): boolean {
  if (!uid || typeof window === "undefined") return false;
  try {
    const existing = readPendingPurge();
    const uids = existing?.uids.includes(uid) ? existing.uids : [...(existing?.uids ?? []), uid];
    window.localStorage.setItem(
      PENDING_PURGE_STORAGE_KEY,
      JSON.stringify({ uids, requestedAt: existing?.requestedAt || Date.now() }),
    );
    return true;
  } catch {
    return false;
  }
}

/** Drops the given uids from the marker (all of them when omitted). */
export function clearPendingPurge(uids?: readonly string[]): void {
  if (typeof window === "undefined") return;
  try {
    if (!uids || uids.length === 0) {
      window.localStorage.removeItem(PENDING_PURGE_STORAGE_KEY);
      return;
    }
    const existing = readPendingPurge();
    if (!existing) return;
    const remaining = existing.uids.filter((uid) => !uids.includes(uid));
    if (remaining.length === 0) {
      window.localStorage.removeItem(PENDING_PURGE_STORAGE_KEY);
    } else {
      window.localStorage.setItem(
        PENDING_PURGE_STORAGE_KEY,
        JSON.stringify({ uids: remaining, requestedAt: existing.requestedAt }),
      );
    }
  } catch {
    // Marker cleanup is best-effort; a stuck marker only re-runs an idempotent purge.
  }
}

function scopedKeyForms(baseKey: string, uid: string): string[] {
  return [
    scopedStorageKey(baseKey, uid),
    `${baseKey}:${uid}`,
    `${baseKey}.${uid}`,
    `${baseKey};${uid}`,
  ];
}

/**
 * Every stored key belonging to `uid` under `baseKeys`, including
 * PREFIX-scoped rows the exact suffix forms miss — e.g. the payment
 * verify-claim guard writes `${base}:${uid}:${scope}`, so only a prefix
 * sweep (`${base}:${uid}:…`) catches its per-scope rows. A following
 * separator (`:`, `.`, `;`) is required so another uid that merely starts
 * with this uid string is never swept.
 *
 * DYNAMIC-SUBKEY family: some per-account caches put a per-record segment
 * between the base and the uid (`burgonomics.ratings.<orderId>::<uid>`).
 * Those end with `::<uid>` but their prefix is not the bare base, so they are
 * matched by "starts with `${base}.` AND ends with `::<uid>`".
 */
function collectScopedSweepKeys(uid: string, baseKeys: readonly string[]): string[] {
  const exact = new Set<string>();
  for (const baseKey of baseKeys) for (const form of scopedKeyForms(baseKey, uid)) exact.add(form);
  const prefixes: string[] = [];
  for (const baseKey of baseKeys) {
    prefixes.push(
      `${baseKey}:${uid}`,
      `${baseKey}::${uid}`,
      `${baseKey}.${uid}`,
      `${baseKey};${uid}`,
    );
  }
  const dynamicBases = baseKeys.map((baseKey) => `${baseKey}.`);
  const uidSuffix = `::${uid}`;
  const keys: string[] = [];
  try {
    for (let i = 0; i < window.localStorage.length; i++) {
      const rawKey = window.localStorage.key(i);
      if (rawKey === null) continue;
      if (exact.has(rawKey)) {
        keys.push(rawKey);
        continue;
      }
      let matched = false;
      for (const prefix of prefixes) {
        if (
          rawKey.startsWith(`${prefix}:`) ||
          rawKey.startsWith(`${prefix}.`) ||
          rawKey.startsWith(`${prefix};`)
        ) {
          keys.push(rawKey);
          matched = true;
          break;
        }
      }
      if (matched) continue;
      if (
        rawKey.endsWith(uidSuffix) &&
        dynamicBases.some(
          (base) => rawKey.startsWith(base) && rawKey.length > base.length + uidSuffix.length,
        )
      ) {
        keys.push(rawKey);
      }
    }
  } catch {
    // Unreadable storage: fall back to the exact forms collected so far.
    for (const form of exact) keys.push(form);
  }
  return keys;
}

function removeScopedKeys(uid: string, baseKeys: readonly string[]): string[] {
  const removed: string[] = [];
  for (const key of collectScopedSweepKeys(uid, baseKeys)) {
    try {
      if (window.localStorage.getItem(key) === null) continue;
      window.localStorage.removeItem(key);
      removed.push(key);
    } catch {
      // Restricted/quota-frozen storage: the pending-purge marker (if the
      // write landed) keeps this uid queued for the next-boot retry.
    }
  }
  return removed;
}

/**
 * The cart is a SINGLE bare key (guest carts must survive sign-in), so a uid
 * suffix never matches it. Attribute it by the owner stamped INSIDE the
 * envelope and remove it ONLY on an exact uid match - never a guest, a legacy
 * (unowned) or another account's cart.
 */
function removeOwnedCart(uid: string, baseKeys: readonly string[]): string[] {
  if (!baseKeys.includes(CART_STORAGE_KEY)) return [];
  try {
    const raw = window.localStorage.getItem(CART_STORAGE_KEY);
    if (raw === null || readCartOwner(raw) !== uid) return [];
    window.localStorage.removeItem(CART_STORAGE_KEY);
    return [CART_STORAGE_KEY];
  } catch {
    return [];
  }
}

/** Verification half of removeOwnedCart: unreadable is NEVER "verified gone". */
function hasRemainingOwnedCart(uid: string, baseKeys: readonly string[]): boolean {
  if (!baseKeys.includes(CART_STORAGE_KEY)) return false;
  try {
    const raw = window.localStorage.getItem(CART_STORAGE_KEY);
    return raw !== null && readCartOwner(raw) === uid;
  } catch {
    return true;
  }
}

/**
 * True while any scoped row for `uid` survives (or storage cannot be read,
 * which is treated as "not verified gone" so the marker is kept).
 *
 * Includes the device-level consent queue: a queued decision tagged with this
 * uid is erased data too, and a failed queue write must keep the marker rather
 * than be forgotten.
 */
function hasRemainingScopedCaches(uid: string, baseKeys: readonly string[]): boolean {
  try {
    if (
      collectScopedSweepKeys(uid, baseKeys).some((key) => window.localStorage.getItem(key) !== null)
    ) {
      return true;
    }
    // Device-level PII is part of the erasure contract too: a frozen profile
    // removal must keep the marker rather than report a clean purge.
    if (hasRemainingDevicePii()) return true;
    if (hasRemainingOwnedCart(uid, baseKeys)) return true;
    return hasConsentQueueEntriesForUid(uid);
  } catch {
    return true;
  }
}

/**
 * Removes every per-uid row of a listed base for ONE uid. Never falls back to
 * the unscoped legacy keys: those are the guest scope, not this account's.
 * Sweeps all three separators writers have used — `::`, the retired `:`, and
 * the dot form (`burg.notifPrefs.v1.<uid>`) of the per-account prefs store —
 * so no per-uid row of a listed base survives in any of them. Returns the keys
 * actually removed so the caller can log an audit trail.
 *
 * Marker-first: the pending-purge marker is written before the first removal
 * and cleared only after storage verifies nothing remains, so an interrupted
 * or failed purge is retried at next boot ({@link retryPendingPurge}).
 */
export function purgeScopedLocalCaches(
  uid: string | null | undefined,
  baseKeys: readonly string[] = USER_SCOPED_CACHE_KEYS,
): string[] {
  if (!uid || typeof window === "undefined") return [];
  const marked = writePendingPurge(uid);
  // The DPDP consent queue is ONE device key holding uid-tagged entries, so it
  // is not a `baseKeys` scope: sweep this account's entries explicitly
  // (W10-R1-F2 — the deleted uid used to stay in it and could be replayed).
  const removed = [
    ...removeScopedKeys(uid, baseKeys),
    ...removeOwnedCart(uid, baseKeys),
    ...purgeConsentQueueForUid(uid),
    // Device-level PII has no uid in its key: sweep it on every erasure pass.
    ...removeDevicePiiKeys(),
  ];
  if (marked && !hasRemainingScopedCaches(uid, baseKeys)) clearPendingPurge([uid]);
  return removed;
}

/**
 * Next-boot retry of any interrupted erasure purge: runs the purge for every
 * uid still on the marker and clears each uid once verified gone. Returns
 * the keys removed by this pass.
 */
export function retryPendingPurge(baseKeys: readonly string[] = USER_SCOPED_CACHE_KEYS): string[] {
  if (typeof window === "undefined") return [];
  const marker = readPendingPurge();
  if (!marker) return [];
  const removed: string[] = [];
  for (const uid of marker.uids) {
    removed.push(
      ...removeScopedKeys(uid, baseKeys),
      ...removeOwnedCart(uid, baseKeys),
      ...purgeConsentQueueForUid(uid),
      ...removeDevicePiiKeys(),
    );
    if (!hasRemainingScopedCaches(uid, baseKeys)) clearPendingPurge([uid]);
  }
  return removed;
}

/** Alias naming the boot-retry call site in authStore. */
export const retryPendingPurgeOnBoot = retryPendingPurge;

/** In-memory Storage stand-in for non-browser (SSR/node test) runtimes. */
export function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
    clear: () => {
      map.clear();
    },
    get length() {
      return map.size;
    },
    key: (index: number) => Array.from(map.keys())[index] ?? null,
  } as Storage;
}

/**
 * localStorage when available, memory storage otherwise.
 *
 * BOTH the availability probe and every later read/write are guarded. The
 * `window.localStorage` PROPERTY ACCESS throws `SecurityError` when cookies/
 * storage are disabled or the page runs in a sandboxed iframe, and a zustand
 * `persist` write happens synchronously inside `set()` - so an uncaught quota
 * (`QuotaExceededError`) or SecurityError escapes the React event handler that
 * triggered the store action (error boundaries do not catch those), or, in
 * `configureAuthUidSource`, aborts the listener loop and leaves the previous
 * account's in-memory rows visible after an account switch.
 */
export function browserOrMemoryStorage(): Storage {
  let backing: Storage | null = null;
  try {
    if (typeof window !== "undefined") backing = window.localStorage ?? null;
  } catch {
    // Storage access itself is denied: use the in-memory stand-in.
    backing = null;
  }
  if (!backing) return createMemoryStorage();
  return createResilientStorage(backing);
}

/**
 * Never-throwing wrapper over a real Storage. Every successful write is mirrored
 * in memory; a read falls back to the mirror when the backing store errors, and
 * a rejected write/remove leaves the mirrored value readable for this SPA session
 * instead of aborting the action. Persistence then may be stale on the device
 * after a quota exhaustion, but the in-memory state stays consistent.
 */
function createResilientStorage(backing: Storage): Storage {
  const mirror = new Map<string, string>();
  // A key whose backing write/remove FAILED is "dirty": reads use the mirror
  // (or null) for it, because the backing store still holds the older value.
  const dirty = new Set<string>();
  // Tombstones keep a refused removal durable for this session.
  const deleted = new Set<string>();
  const keys = (): string[] => {
    const union = new Set<string>(mirror.keys());
    try {
      for (let i = 0; i < backing.length; i += 1) {
        const key = backing.key(i);
        if (key && !deleted.has(key)) union.add(key);
      }
    } catch {
      // A failed enumeration still exposes the mirrored keys.
    }
    return Array.from(union);
  };
  return {
    getItem: (key: string): string | null => {
      if (deleted.has(key)) return null;
      if (!dirty.has(key)) {
        try {
          // The backing store is the source of truth for clean keys: tests and
          // other code write localStorage directly, and a mirror-first read
          // would hide those writes.
          return backing.getItem(key);
        } catch {
          // Fall through to the mirror.
        }
      }
      return mirror.get(key) ?? null;
    },
    setItem: (key: string, value: string): void => {
      mirror.set(key, value);
      deleted.delete(key);
      try {
        backing.setItem(key, value);
        dirty.delete(key);
      } catch {
        // Quota/SecurityError: the value stays readable from the mirror.
        dirty.add(key);
      }
    },
    removeItem: (key: string): void => {
      mirror.delete(key);
      try {
        backing.removeItem(key);
        dirty.delete(key);
        deleted.delete(key);
      } catch {
        // The tombstone keeps the removal durable for this session.
        dirty.delete(key);
        deleted.add(key);
      }
    },
    clear: (): void => {
      const prior = keys();
      mirror.clear();
      try {
        backing.clear();
        dirty.clear();
        deleted.clear();
      } catch {
        // The tombstones keep the store empty for this session.
        for (const key of prior) deleted.add(key);
        dirty.clear();
      }
    },
    get length(): number {
      return keys().length;
    },
    key: (index: number): string | null => keys()[index] ?? null,
  } as Storage;
}

/**
 * Reads a persisted zustand payload straight from storage for `uid`
 * (scoped key first; legacy fallback only when `legacyFallbackRead`) — the
 * same "read the incoming scope BEFORE setState" discipline addressStore
 * uses, because setState's persist write-back is synchronous while a
 * rehydrate read is async (clearing first would persist [] over the
 * incoming scope before its read lands). Setting the just-read rows makes
 * the write-back echo identical content.
 */
export function readScopedPersisted<T>(
  baseKey: string,
  uid: string | null,
  parse: (state: Record<string, unknown>) => T,
  empty: T,
  legacyFallbackRead = false,
): T {
  if (typeof window === "undefined") return empty;
  try {
    let raw = window.localStorage.getItem(scopedStorageKey(baseKey, uid));
    let fromLegacy = false;
    if (raw === null && legacyFallbackRead && uid) {
      raw = window.localStorage.getItem(baseKey);
      fromLegacy = raw !== null;
    }
    if (!raw) return empty;
    const parsed = JSON.parse(raw) as { state?: Record<string, unknown> };
    if (!parsed?.state || typeof parsed.state !== "object") return empty;
    const result = parse(parsed.state);
    // Consume-on-handoff only AFTER a successful parse (see
    // scopedNamespacedStorage.getItem): removing first turned a corrupt
    // legacy payload into data loss. The caller's setState write-back
    // lands the value under `::uid`.
    if (fromLegacy) {
      try {
        window.localStorage.removeItem(baseKey);
      } catch {
        // Best-effort consume; the scoped write-back supersedes the row.
      }
    }
    return result;
  } catch {
    return empty;
  }
}
