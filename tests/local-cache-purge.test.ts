/** @vitest-environment jsdom */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

/**
 * F10 (P3 privacy) — after an account is DELETED the uid is gone forever, so
 * the `key::uid` caches it left on the device are dead personal data. The
 * sign-out that follows deletion purges exactly that uid's scopes and touches
 * nothing belonging to another account on the same device.
 */
vi.mock("firebase/firestore", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, doc: vi.fn((...a: unknown[]) => a), getDoc: vi.fn() };
});

import {
  purgeScopedLocalCaches,
  scopedStorageKey,
  USER_SCOPED_CACHE_KEYS,
  readPendingPurge,
} from "../src/features/auth/utils/scopedPersistence";

const UID_A = "uid_deleted";
const UID_B = "uid_other";
const NOTIF_PREFS_BASE = "burg.notifPrefs.v1";

describe("purgeScopedLocalCaches (F10)", () => {
  beforeEach(() => {
    window.localStorage.clear();
    for (const base of USER_SCOPED_CACHE_KEYS) {
      window.localStorage.setItem(scopedStorageKey(base, UID_A), `{"owner":"${UID_A}"}`);
      window.localStorage.setItem(scopedStorageKey(base, UID_B), `{"owner":"${UID_B}"}`);
      // Guest / legacy scope: never this account's rows.
      window.localStorage.setItem(base, `{"owner":"guest"}`);
    }
  });

  afterEach(() => {
    window.localStorage.clear();
  });

  it("removes only the deleted uid's caches", () => {
    const removed = purgeScopedLocalCaches(UID_A);

    expect(removed).toHaveLength(USER_SCOPED_CACHE_KEYS.length);
    for (const base of USER_SCOPED_CACHE_KEYS) {
      expect(window.localStorage.getItem(scopedStorageKey(base, UID_A))).toBeNull();
    }
  });

  it("purges dot-separated notification prefs for the deleted uid only", () => {
    const mine = `${NOTIF_PREFS_BASE}.${UID_A}`;
    const other = `${NOTIF_PREFS_BASE}.${UID_B}`;
    const retired = `${NOTIF_PREFS_BASE}:${UID_A}`;
    window.localStorage.setItem(mine, JSON.stringify({ offers: false, uid: UID_A }));
    window.localStorage.setItem(other, JSON.stringify({ offers: true, uid: UID_B }));
    window.localStorage.setItem(retired, JSON.stringify({ offers: false, uid: UID_A }));

    const removed = purgeScopedLocalCaches(UID_A);

    expect(removed).toContain(mine);
    expect(removed).toContain(retired);
    expect(window.localStorage.getItem(mine)).toBeNull();
    expect(window.localStorage.getItem(retired)).toBeNull();
    expect(window.localStorage.getItem(other)).not.toBeNull();
    expect(window.localStorage.getItem(`${NOTIF_PREFS_BASE}::${UID_B}`)).not.toBeNull();
    expect(window.localStorage.getItem(NOTIF_PREFS_BASE)).toBe(`{"owner":"guest"}`);
    expect(USER_SCOPED_CACHE_KEYS).toContain(NOTIF_PREFS_BASE);
  });

  it("leaves the other account's scopes and the guest scope intact", () => {
    purgeScopedLocalCaches(UID_A);

    for (const base of USER_SCOPED_CACHE_KEYS) {
      expect(window.localStorage.getItem(scopedStorageKey(base, UID_B))).toBe(
        `{"owner":"${UID_B}"}`,
      );
      expect(window.localStorage.getItem(base)).toBe(`{"owner":"guest"}`);
    }
  });

  it("reports only keys that actually existed", () => {
    window.localStorage.clear();
    window.localStorage.setItem(scopedStorageKey("burg.addresses", UID_A), "[]");

    expect(purgeScopedLocalCaches(UID_A)).toEqual([`burg.addresses::${UID_A}`]);
  });

  it("is a no-op for a missing uid", () => {
    expect(purgeScopedLocalCaches(null)).toEqual([]);
    expect(purgeScopedLocalCaches(undefined)).toEqual([]);
    for (const base of USER_SCOPED_CACHE_KEYS) {
      expect(window.localStorage.getItem(scopedStorageKey(base, UID_A))).not.toBeNull();
    }
  });

  it("does not touch unrelated device keys (device token, consent)", () => {
    window.localStorage.setItem("burg.device_token", "fcm-token");
    window.localStorage.setItem("burg.dpdp_consent_granted", "true");

    purgeScopedLocalCaches(UID_A);

    expect(window.localStorage.getItem("burg.device_token")).toBe("fcm-token");
    expect(window.localStorage.getItem("burg.dpdp_consent_granted")).toBe("true");
  });

  it("sweeps dynamic-subkey rating rows for the deleted uid only", () => {
    // Ratings key on the order id BETWEEN the base and the uid:
    // `burgonomics.ratings.<orderId>::<uid>`.
    const mine = `burgonomics.ratings.ord_1::${UID_A}`;
    const mineTwo = `burgonomics.ratings.ord_2::${UID_A}`;
    const theirs = `burgonomics.ratings.ord_1::${UID_B}`;
    // A uid that merely starts with ours must not be swept.
    const lookalike = `burgonomics.ratings.ord_1::${UID_A}2`;
    window.localStorage.setItem(mine, JSON.stringify({ stars: 5, tags: [], sent: true }));
    window.localStorage.setItem(mineTwo, JSON.stringify({ stars: 4, tags: [], sent: false }));
    window.localStorage.setItem(theirs, JSON.stringify({ stars: 3, tags: [], sent: true }));
    window.localStorage.setItem(lookalike, JSON.stringify({ stars: 1, tags: [], sent: true }));

    const removed = purgeScopedLocalCaches(UID_A);

    expect(removed).toContain(mine);
    expect(removed).toContain(mineTwo);
    expect(window.localStorage.getItem(mine)).toBeNull();
    expect(window.localStorage.getItem(mineTwo)).toBeNull();
    expect(window.localStorage.getItem(theirs)).not.toBeNull();
    expect(window.localStorage.getItem(lookalike)).not.toBeNull();
  });
});

describe("account erasure removes device-level PII that has no uid in its key", () => {
  it("removes the profile cache on the deletion purge", () => {
    // `burg.profile` holds name/phone/email/DOB under a SINGLE key, so the
    // `<base>::<uid>` sweep could never reach it; it used to survive the
    // confirmed deletion until the later logout cleared it.
    window.localStorage.clear();
    window.localStorage.setItem(
      "burg.profile",
      JSON.stringify({ state: { profile: { id: "uid_deleted" } } }),
    );
    window.localStorage.setItem("burg.orders::uid_other", "{}");

    const removed = purgeScopedLocalCaches("uid_deleted");

    expect(window.localStorage.getItem("burg.profile")).toBeNull();
    expect(removed).toContain("burg.profile");
    // Another account's scope is untouched.
    expect(window.localStorage.getItem("burg.orders::uid_other")).toBe("{}");
  });

  it("clears the pending-purge marker once the profile removal succeeded", () => {
    window.localStorage.clear();
    window.localStorage.setItem("burg.profile", "{}");
    purgeScopedLocalCaches("uid_deleted");
    expect(window.localStorage.getItem("burg.profile")).toBeNull();
    // Nothing remains for this uid -> the next-boot retry marker is cleared.
    expect(readPendingPurge()).toBeNull();
  });

  it("keeps the pending-purge marker when a device PII key cannot be removed", () => {
    // Storage frozen/quota: the profile must not be reported purged and the
    // marker keeps the uid queued for the next boot.
    window.localStorage.clear();
    window.localStorage.setItem("burg.profile", "{}");
    const proto = Object.getPrototypeOf(window.localStorage) as Storage;
    const realRemove = proto.removeItem;
    const spy = vi.spyOn(proto, "removeItem").mockImplementation(function (
      this: Storage,
      key: string,
    ) {
      if (key === "burg.profile") throw new Error("quota frozen");
      return realRemove.call(this, key);
    });
    try {
      purgeScopedLocalCaches("uid_deleted");
      expect(window.localStorage.getItem("burg.profile")).toBe("{}");
      expect(readPendingPurge()).not.toBeNull();
    } finally {
      spy.mockRestore();
    }
  });
});
