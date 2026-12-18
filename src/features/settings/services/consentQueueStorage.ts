/**
 * Storage primitive for the durable pending-consent queue.
 *
 * Deliberately import-free at runtime and kept apart from `consentPending.ts`
 * (which owns the consent semantics: what to queue, when to clear, when to
 * replay) for two reasons:
 *
 *   1. Cycle-free erasure. Deleting an account must also drop that uid's queued
 *      consent decisions, so the purge in `auth/utils/scopedPersistence` has to
 *      reach this queue's key and entry shape. `consentPending` imports
 *      scopedPersistence for the current uid, so the reverse import would be a
 *      cycle whose partial initialisation leaves `currentScopedUid` unbound
 *      while `consentPending`'s module body registers its auth listener.
 *   2. One definition of the stored shape. Entry validation lives next to the
 *      key it validates, so the queue and the purge agree by construction.
 *
 * The queue is ONE device-level key holding uid-tagged entries (`uid: null` is
 * a guest choice), which is why erasure removes entries BY uid instead of
 * deleting the key.
 */
import type { ConsentPurpose } from "@/features/settings/services/consentService";

export const CONSENT_PENDING_SYNC_KEY = "burg.dpdp_consent_pending_sync";

/** Optional purposes only: `essential` rests on the contract, not consent. */
const CONSENT_PURPOSES: readonly ConsentPurpose[] = [
  "essential",
  "analytics",
  "personalized_ads",
  "whatsapp_updates",
  "marketing",
];

export interface PendingConsentEntry {
  purpose: ConsentPurpose;
  granted: boolean;
  /** Which surface recorded the choice ("banner", "settings", ...). */
  method: string;
  /** Notice version shown to the customer when the choice was made. */
  noticeVersion: string | null;
  /** ISO timestamp of the decision, echoed into nothing — evidence of recency. */
  queuedAt: string;
  /** Account signed in at decision time; null = guest choice on this device. */
  uid: string | null;
}

interface PendingConsentFile {
  v: 1;
  entries: PendingConsentEntry[];
}

function storage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

function isPurpose(value: unknown): value is ConsentPurpose {
  return typeof value === "string" && (CONSENT_PURPOSES as readonly string[]).includes(value);
}

function isEntry(value: unknown): value is PendingConsentEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  return (
    isPurpose(entry.purpose) &&
    typeof entry.granted === "boolean" &&
    typeof entry.method === "string" &&
    typeof entry.queuedAt === "string" &&
    (typeof entry.uid === "string" || entry.uid === null)
  );
}

/** Every queued decision; the legacy `"true"` flag reads as a guest banner accept. */
export function readConsentQueueEntries(): PendingConsentEntry[] {
  const store = storage();
  if (!store) return [];
  try {
    const raw = store.getItem(CONSENT_PENDING_SYNC_KEY);
    if (!raw) return [];
    // Legacy boolean written by W8-R1-F1: the banner's accept, nothing more.
    if (raw === "true") {
      return [
        {
          purpose: "essential",
          granted: true,
          method: "banner",
          noticeVersion: null,
          queuedAt: new Date(0).toISOString(),
          uid: null,
        },
      ];
    }
    const parsed = JSON.parse(raw) as Partial<PendingConsentFile> | null;
    const entries = Array.isArray(parsed?.entries) ? parsed.entries : [];
    return entries.filter(isEntry);
  } catch {
    return [];
  }
}

export function writeConsentQueueEntries(entries: PendingConsentEntry[]): void {
  const store = storage();
  if (!store) return;
  try {
    if (entries.length === 0) store.removeItem(CONSENT_PENDING_SYNC_KEY);
    else store.setItem(CONSENT_PENDING_SYNC_KEY, JSON.stringify({ v: 1, entries }));
  } catch {
    // Quota / private mode: the queue is best-effort bookkeeping. The device
    // choice itself lives in the settings store and is not affected.
  }
}

/** Separators earlier writers used for per-uid rows of a device-level key. */
const SCOPED_SEPARATORS = ["::", ":", ".", ";"] as const;

/** Defensive: no current writer scopes this key, but a purge must catch one. */
function scopedQueueKeys(uid: string): string[] {
  return SCOPED_SEPARATORS.map((separator) => `${CONSENT_PENDING_SYNC_KEY}${separator}${uid}`);
}

/**
 * Erasure sweep: drops ONE account's queued decisions (DPDP account deletion).
 *
 * Only entries TAGGED with that uid are removed, in the shared device key and
 * in any per-uid copy a retired build may have written. Guest entries
 * (`uid: null`) and other accounts' entries are left untouched: they are not
 * provably the deleted account's data. An unparseable payload is also left in
 * place — there is no attributable evidence to remove, and clearing it would
 * destroy another device user's only trace of a pending choice.
 *
 * Returns the keys actually removed, for the purge audit trail.
 */
export function purgeConsentQueueForUid(uid: string | null | undefined): string[] {
  if (!uid) return [];
  const store = storage();
  if (!store) return [];
  const removed: string[] = [];
  for (const key of scopedQueueKeys(uid)) {
    try {
      if (store.getItem(key) === null) continue;
      store.removeItem(key);
      removed.push(key);
    } catch {
      // Restricted/quota-frozen storage: the pending-purge marker keeps the
      // uid queued for the next-boot retry.
    }
  }
  const entries = readConsentQueueEntries();
  const kept = entries.filter((entry) => entry.uid !== uid);
  if (kept.length !== entries.length) {
    writeConsentQueueEntries(kept);
    removed.push(CONSENT_PENDING_SYNC_KEY);
  }
  return removed;
}

/**
 * True while `uid` still has a queued decision. Used by the erasure purge to
 * decide whether the pending-purge marker may be cleared, so a queue write that
 * failed under quota is retried at next boot instead of being forgotten.
 */
export function hasConsentQueueEntriesForUid(uid: string): boolean {
  if (!uid) return false;
  const store = storage();
  if (!store) return false;
  try {
    if (scopedQueueKeys(uid).some((key) => store.getItem(key) !== null)) return true;
    const raw = store.getItem(CONSENT_PENDING_SYNC_KEY);
    // A legacy bare flag carries no uid, so it cannot prove anything about this
    // account; a corrupt payload is left in place by the purge too.
    if (!raw || raw === "true") return false;
    return readConsentQueueEntries().some((entry) => entry.uid === uid);
  } catch {
    // Unreadable storage: treat as "not verified gone" (fail closed).
    return true;
  }
}
