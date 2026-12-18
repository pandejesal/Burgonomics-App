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
 *
 * The key and the stored shape live in `consentQueueStorage.ts` (an
 * import-free leaf) so the account-deletion purge can remove one uid's entries
 * without importing this service layer; that module also documents why.
 */
import { fail, type ApiResult } from "@/core/network/http";
import { currentScopedUid, onAuthUidChange } from "@/features/auth/utils/scopedPersistence";
import {
  recordConsent,
  type ConsentPurpose,
  type ConsentSyncOutcome,
} from "@/features/settings/services/consentService";
import { CONSENT_NOTICE_VERSION } from "@/features/settings/services/consentNotice";
import {
  CONSENT_PENDING_SYNC_KEY,
  purgeConsentQueueForUid,
  readConsentQueueEntries as readEntries,
  writeConsentQueueEntries as writeEntries,
  type PendingConsentEntry,
} from "@/features/settings/services/consentQueueStorage";

// `ConsentBanner` (and the screens/tests that import it) treat this module as
// the consent surface, so the key stays re-exported from here.
export { CONSENT_PENDING_SYNC_KEY, purgeConsentQueueForUid };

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
    const res = await recordConsent(purpose, granted, method, noticeVersion, queued.uid);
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
 * and the first flush may still be in flight. Same-account callers share one
 * pass; a pass requested for a DIFFERENT account is chained after the current
 * one instead of joining it (W12-R1-F3) — otherwise account B's queued
 * decisions waited for the next auth event because B's flush returned A's
 * promise.
 */
let flushInFlight: { uid: string | null; promise: Promise<void> } | null = null;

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
export function flushPendingConsentSync(): Promise<void> {
  const uid = currentScopedUid();
  if (flushInFlight?.uid === uid) return flushInFlight.promise;
  if (flushableEntries(uid).length === 0) {
    // Nothing for this account yet: settle after any in-flight pass (which may
    // claim a guest entry) without starting an empty one that would later
    // swallow a same-account flush.
    return flushInFlight?.promise ?? Promise.resolve();
  }
  const previous = flushInFlight?.promise ?? null;

  const run = async () => {
    if (previous) {
      // Never let an earlier pass's rejection swallow this one; the entries it
      // failed to record stay queued for this pass.
      try {
        await previous;
      } catch {
        /* earlier pass failed; its entries stayed queued */
      }
    }
    // The account may have changed while waiting for the previous pass.
    const passUid = currentScopedUid();
    // Re-read per entry: a neighbour may have re-queued the same purpose.
    const targets = flushableEntries(passUid);
    for (const target of targets) {
      const current = readEntries().find((entry) => sameEntry(entry, target));
      if (!current) continue;
      let entry = current;
      if (entry.uid === null && passUid !== null) {
        // Claim the device choice for this account before the POST settles.
        const claimed = { ...entry, uid: passUid };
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
          entry.uid,
        );
        if (res.success && res.data.synced) clearPendingConsent(entry);
      } catch {
        // Transport blow-up: keep the entry for the next authenticated pass.
      }
    }
  };

  const promise = run();
  flushInFlight = { uid, promise };
  // Retire only this pass: a later chained pass owns the latch by now.
  void promise.then(
    () => {
      if (flushInFlight?.promise === promise) flushInFlight = null;
    },
    () => {
      if (flushInFlight?.promise === promise) flushInFlight = null;
    },
  );
  return promise;
}

// A consent recorded while signed out (or while the ledger was unreachable)
// must reach the account as soon as one exists. Registered here rather than in
// the banner so a settings-only session flushes too.
onAuthUidChange((uid) => {
  if (!uid) return;
  void flushPendingConsentSync();
});
