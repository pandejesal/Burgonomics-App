/**
 * Durable pending-consent queue.
 *
 * W9-R1-F1/F2: a consent decision is written to the device first, then mirrored
 * to `users/{uid}/consent_events` by `recordConsent`. "Device-only" outcomes are
 * real outcomes, not successes: a signed-out accept, a 404 build, or a
 * transport failure leaves the account copy unwritten. The old code kept ONE
 * boolean for that, only on the banner path — an analytics / personalised-ads
 * toggle answered `synced: false` and the pending flag was never set, so the
 * Settings screen's "recorded on your account as consent evidence" was false
 * with nothing scheduled to make it true.
 *
 * This module generalises that flag into a queue of
 * `{ purpose, granted, method, noticeVersion, queuedAt, uid }` entries:
 *
 *   - `recordConsentDurably` queues the decision BEFORE the POST, so closing
 *     the tab mid-request (or a crash) cannot lose the evidence, and clears the
 *     entry only when the server CONFIRMS the record (`synced: true`).
 *   - `flushPendingConsentSync` replays every queued purpose on the next
 *     authenticated session (`onAuthUidChange`), one POST per purpose, with an
 *     in-flight latch so overlapping auth events never double-write.
 *   - Entries are tagged with the uid that was signed in when the choice was
 *     made. A guest choice (`uid: null`) is claimed by the first account that
 *     signs in on this device; a choice made by account A is never replayed
 *     onto account B.
 *
 * Storage is a single localStorage key. The legacy representation (`"true"`,
 * written by W8-R1-F1) is still read as "essential, granted, banner" so an
 * upgrade keeps a pending accept instead of dropping it. An unparseable value
 * is left in place (never silently cleared) — there is no evidence to recover,
 * but overwriting it would erase the only trace that one existed.
 */
import { fail, type ApiResult } from "@/core/network/http";
import { currentScopedUid, onAuthUidChange } from "@/features/auth/utils/scopedPersistence";
import {
  recordConsent,
  type ConsentPurpose,
  type ConsentSyncOutcome,
} from "@/features/settings/services/consentService";
import { CONSENT_NOTICE_VERSION } from "@/features/settings/services/consentNotice";

export const CONSENT_PENDING_SYNC_KEY = "burg.dpdp_consent_pending_sync";

/** Optional purposes only: `essential` rests on the contract, not consent. */
const CONSENT_PURPOSES: readonly ConsentPurpose[] = [
  "essential",
  "analytics",
  "personalized_ads",
  "whatsapp_updates",
  "marketing",
];

interface PendingConsentEntry {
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

function readEntries(): PendingConsentEntry[] {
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

function writeEntries(entries: PendingConsentEntry[]): void {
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

/** True while at least one decision still needs an account-scoped record. */
export function isConsentSyncPending(): boolean {
  return readEntries().length > 0;
}

/** Purposes currently queued, for copy and tests. */
export function pendingConsentPurposes(): ConsentPurpose[] {
  return readEntries().map((entry) => entry.purpose);
}

/** Entry identity for compare-and-clear: a re-queue during a POST must survive. */
function sameEntry(a: PendingConsentEntry, b: PendingConsentEntry): boolean {
  return a.purpose === b.purpose && a.uid === b.uid && a.queuedAt === b.queuedAt;
}

/**
 * Replaces any earlier pending decision for the same (account, purpose): the
 * latest choice is the evidence that matters, so a toggle turned on and off
 * offline records exactly one final state, not a contradictory pile.
 */
export function queuePendingConsent(
  purpose: ConsentPurpose,
  granted: boolean,
  method: string,
  noticeVersion: string | null = CONSENT_NOTICE_VERSION,
): PendingConsentEntry {
  const uid = currentScopedUid();
  const entry: PendingConsentEntry = {
    purpose,
    granted,
    method,
    noticeVersion,
    queuedAt: new Date().toISOString(),
    uid,
  };
  const kept = readEntries().filter(
    (existing) => !(existing.purpose === purpose && existing.uid === uid),
  );
  writeEntries([...kept, entry]);
  return entry;
}

/** Drops a queued decision, but only the exact incarnation that was confirmed. */
export function clearPendingConsent(entry: PendingConsentEntry): void {
  const remaining = readEntries().filter((existing) => !sameEntry(existing, entry));
  writeEntries(remaining);
}

/** Entries this account may flush: its own, plus unclaimed guest choices. */
function flushableEntries(uid: string | null): PendingConsentEntry[] {
  return readEntries().filter((entry) => entry.uid === null || entry.uid === uid);
}

/**
 * Records a consent decision with durable retry.
 *
 * The queue entry is written synchronously FIRST (W9-R1-F2): a tab closed while
 * the POST is in flight keeps the evidence. The entry is removed only when the
 * server confirms the write, so `synced: false` (signed out / 404 build) and
 * retryable failures both stay queued for the next authenticated flush.
 */
export async function recordConsentDurably(
  purpose: ConsentPurpose,
  granted: boolean,
  method: string,
  noticeVersion: string | null = CONSENT_NOTICE_VERSION,
): Promise<ApiResult<ConsentSyncOutcome>> {
  const queued = queuePendingConsent(purpose, granted, method, noticeVersion);
  try {
    const res = await recordConsent(purpose, granted, method, noticeVersion);
    if (res.success && res.data.synced) clearPendingConsent(queued);
    return res;
  } catch {
    return fail(
      "CONSENT_SYNC_FAILED",
      "Your choice is saved on this device, but we couldn't save it to your account. Please try again.",
      true,
    );
  }
}

/**
 * Auth listeners can fire more than once for the same session (token refresh),
 * and the first flush may still be in flight. Concurrent callers share one
 * pass; each purpose is attempted exactly once per pass.
 */
let flushInFlight: Promise<void> | null = null;

/**
 * Replays every pending decision that belongs to this device or the current
 * account. Called on auth UID change (including the initial emit for an already
 * signed-in session) and available for explicit retries.
 *
 * A guest entry is CLAIMED by the first signed-in account that flushes it, so a
 * later account on the same device never inherits it. Failures leave the entry
 * queued; a non-retryable refusal (e.g. 401) also leaves it, because the next
 * session may be able to record it.
 */
export async function flushPendingConsentSync(): Promise<void> {
  if (flushInFlight) return flushInFlight;
  const uid = currentScopedUid();
  if (flushableEntries(uid).length === 0) return;

  flushInFlight = (async () => {
    try {
      // Re-read per entry: a neighbour may have re-queued the same purpose.
      const targets = flushableEntries(uid);
      for (const target of targets) {
        const current = readEntries().find((entry) => sameEntry(entry, target));
        if (!current) continue;
        let entry = current;
        if (entry.uid === null && uid !== null) {
          // Claim the device choice for this account before the POST settles.
          const claimed = { ...entry, uid };
          writeEntries(
            readEntries().map((existing) => (sameEntry(existing, entry) ? claimed : existing)),
          );
          entry = claimed;
        }
        try {
          const res = await recordConsent(
            entry.purpose,
            entry.granted,
            entry.method,
            entry.noticeVersion,
          );
          if (res.success && res.data.synced) clearPendingConsent(entry);
        } catch {
          // Transport blow-up: keep the entry for the next authenticated pass.
        }
      }
    } finally {
      flushInFlight = null;
    }
  })();
  return flushInFlight;
}

// A consent recorded while signed out (or while the ledger was unreachable)
// must reach the account as soon as one exists. Registered here rather than in
// the banner so a settings-only session flushes too.
onAuthUidChange((uid) => {
  if (!uid) return;
  void flushPendingConsentSync();
});
