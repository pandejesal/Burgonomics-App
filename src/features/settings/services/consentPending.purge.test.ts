/** @vitest-environment jsdom */
/**
 * W10-R1-F2 — account deletion used to leave the deleted uid inside the
 * device-level consent queue (`burg.dpdp_consent_pending_sync`), because that
 * key is not a `key::uid` scope the purge sweeps. Erasure now drops that
 * account's queued decisions — in the shared key and in any per-uid copy a
 * retired build may have written — while leaving other accounts' entries, guest
 * entries and unreadable payloads alone.
 */
import { beforeEach, describe, expect, it } from "vitest";

import {
  clearPendingPurge,
  purgeScopedLocalCaches,
  readPendingPurge,
  retryPendingPurge,
  writePendingPurge,
} from "@/features/auth/utils/scopedPersistence";

const QUEUE_KEY = "burg.dpdp_consent_pending_sync";
const UID_A = "uid_deleted";
const UID_B = "uid_other";

function entry(
  purpose: string,
  granted: boolean,
  uid: string | null,
  queuedAt = "2026-12-18T00:00:00.000Z",
): Record<string, unknown> {
  return { purpose, granted, method: "settings", noticeVersion: "2026-12-14", queuedAt, uid };
}

function seedQueue(entries: Array<Record<string, unknown>>): void {
  localStorage.setItem(QUEUE_KEY, JSON.stringify({ v: 1, entries }));
}

function readQueue(): Array<Record<string, unknown>> {
  const raw = localStorage.getItem(QUEUE_KEY);
  if (!raw || raw === "true") return [];
  return (JSON.parse(raw) as { entries: Array<Record<string, unknown>> }).entries;
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  clearPendingPurge();
});

describe("erasure drops the deleted account's queued consent", () => {
  it("removes only the deleted uid's entries and keeps every other device user's", () => {
    seedQueue([
      entry("analytics", true, UID_A),
      entry("personalized_ads", true, UID_A),
      entry("analytics", false, UID_B),
      entry("marketing", true, null),
    ]);

    const removed = purgeScopedLocalCaches(UID_A);

    expect(removed).toContain(QUEUE_KEY);
    const remaining = readQueue();
    expect(remaining).toHaveLength(2);
    expect(remaining.every((row) => row.uid !== UID_A)).toBe(true);
    expect(remaining).toContainEqual(expect.objectContaining({ uid: UID_B, granted: false }));
    expect(remaining).toContainEqual(expect.objectContaining({ uid: null, purpose: "marketing" }));
  });

  it("drops the whole key once the deleted account was the only entry", () => {
    seedQueue([entry("analytics", true, UID_A)]);

    purgeScopedLocalCaches(UID_A);

    expect(localStorage.getItem(QUEUE_KEY)).toBeNull();
  });

  it("also sweeps per-uid copies of the queue key, keeping the other account's", () => {
    const mine = [`${QUEUE_KEY}::${UID_A}`, `${QUEUE_KEY}:${UID_A}`, `${QUEUE_KEY}.${UID_A}`];
    const theirs = [`${QUEUE_KEY}::${UID_B}`, `${QUEUE_KEY}.${UID_B}`];
    for (const key of [...mine, ...theirs]) localStorage.setItem(key, "{}");

    const removed = purgeScopedLocalCaches(UID_A);

    for (const key of mine) {
      expect(removed).toContain(key);
      expect(localStorage.getItem(key)).toBeNull();
    }
    for (const key of theirs) expect(localStorage.getItem(key)).toBe("{}");
  });

  it("leaves a guest legacy flag and an unreadable payload in place", () => {
    // Bare `"true"` carries no uid: it is a device/guest choice, not provably
    // the deleted account's data.
    localStorage.setItem(QUEUE_KEY, "true");
    purgeScopedLocalCaches(UID_A);
    expect(localStorage.getItem(QUEUE_KEY)).toBe("true");

    localStorage.setItem(QUEUE_KEY, "{not json");
    purgeScopedLocalCaches(UID_A);
    expect(localStorage.getItem(QUEUE_KEY)).toBe("{not json");
  });

  it("keeps the device consent flag (not per-account queue metadata)", () => {
    localStorage.setItem("burg.dpdp_consent_granted", "true");
    seedQueue([entry("analytics", true, UID_A)]);

    purgeScopedLocalCaches(UID_A);

    expect(localStorage.getItem("burg.dpdp_consent_granted")).toBe("true");
    expect(readQueue()).toEqual([]);
  });

  it("the next-boot retry of an interrupted purge sweeps the queue too", () => {
    seedQueue([entry("analytics", true, UID_A), entry("analytics", true, UID_B)]);
    writePendingPurge(UID_A);
    expect(readPendingPurge()?.uids).toEqual([UID_A]);

    const removed = retryPendingPurge();

    expect(removed).toContain(QUEUE_KEY);
    expect(readQueue()).toEqual([expect.objectContaining({ uid: UID_B })]);
    // Verified gone (including the queue), so the marker is retired.
    expect(readPendingPurge()).toBeNull();
  });
});
