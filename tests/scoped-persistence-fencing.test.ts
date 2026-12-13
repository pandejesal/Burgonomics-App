/** @vitest-environment jsdom */
/**
 * Regression — two scopedPersistence defects:
 *
 * 1. UID FENCING: `scopedNamespacedStorage.clear()` delegated to
 *    `base.clear()`, wiping EVERY account's scopes plus unrelated device
 *    keys; `length`/`key(i)` likewise enumerated the whole base storage,
 *    exposing other accounts' rows. Clear/enumeration must be scoped to
 *    the current uid (guest = unscoped rows only).
 *
 * 2. LEGACY KEYS: a `legacyFallbackRead` handoff returned the guest
 *    legacy row but never consumed it, so the same value was re-handed to
 *    every later signed-in account (and back to guest) on the device.
 *    The handoff is one-time: fallback reads consume the legacy row;
 *    scoped hits and guest reads never touch it.
 */
import { describe, it, expect, beforeEach } from "vitest";

import {
  configureAuthUidSource,
  scopedNamespacedStorage,
  readScopedPersisted,
} from "../src/features/auth/utils/scopedPersistence";

type Listener = (s: { user?: { id?: string } | null }) => void;

let authUid: string | null = null;
let authListeners: Listener[] = [];

const setAuthUid = (uid: string | null) => {
  authUid = uid;
  const snapshot = { user: uid ? { id: uid } : null };
  for (const l of [...authListeners]) l(snapshot);
};

configureAuthUidSource({
  getUid: () => authUid,
  subscribe: (listener) => {
    authListeners.push(listener);
    return () => {
      authListeners = authListeners.filter((l) => l !== listener);
    };
  },
});

beforeEach(() => {
  window.localStorage.clear();
  setAuthUid(null);
});

describe("scopedNamespacedStorage fencing (clear/length/key)", () => {
  it("clear() removes only the current uid's rows", () => {
    const base = window.localStorage;
    base.setItem("burg.demo::u1", "one");
    base.setItem("burg.demo::u2", "two");
    base.setItem("burg.demo", "guest");
    base.setItem("burg.device_token", "fcm-token");

    setAuthUid("u1");
    scopedNamespacedStorage(base).clear();

    expect(base.getItem("burg.demo::u1")).toBeNull();
    expect(base.getItem("burg.demo::u2")).toBe("two");
    expect(base.getItem("burg.demo")).toBe("guest");
    expect(base.getItem("burg.device_token")).toBe("fcm-token");
  });

  it("length/key() enumerate only the current scope", () => {
    const base = window.localStorage;
    base.setItem("burg.demo::u1", "one");
    base.setItem("burg.other::u1", "one-b");
    base.setItem("burg.demo::u2", "two");
    base.setItem("burgonomics_customer_tickets:u2", "tickets-u2");
    base.setItem("burg.demo", "guest");

    const storage = scopedNamespacedStorage(base);
    setAuthUid("u1");
    expect(storage.length).toBe(2);
    expect([storage.key(0), storage.key(1)].sort()).toEqual([
      "burg.demo::u1",
      "burg.other::u1",
    ]);
    expect(storage.key(2)).toBeNull();

    // Guest scope: unscoped rows only — no signed-in rows in either form.
    setAuthUid(null);
    expect(storage.length).toBe(1);
    expect(storage.key(0)).toBe("burg.demo");
  });
});

describe("legacy fallback handoff consumes the legacy row", () => {
  it("scoped storage: fallback reads the legacy value once, then it is gone", () => {
    const base = window.localStorage;
    const storage = scopedNamespacedStorage(base, { legacyFallbackRead: true });
    base.setItem("burg.demo", "guest-entered");

    setAuthUid("u1");
    expect(storage.getItem("burg.demo")).toBe("guest-entered");
    expect(base.getItem("burg.demo")).toBeNull();

    // A later account on this device does not inherit the handed-off value.
    setAuthUid("u2");
    expect(storage.getItem("burg.demo")).toBeNull();
  });

  it("scoped storage: a scoped hit never consumes the legacy row", () => {
    const base = window.localStorage;
    const storage = scopedNamespacedStorage(base, { legacyFallbackRead: true });
    base.setItem("burg.demo", "guest-entered");
    base.setItem("burg.demo::u1", "u1-data");

    setAuthUid("u1");
    expect(storage.getItem("burg.demo")).toBe("u1-data");
    expect(base.getItem("burg.demo")).toBe("guest-entered");
  });

  it("guest reads keep their legacy row (guest is the owner)", () => {
    const base = window.localStorage;
    const storage = scopedNamespacedStorage(base, { legacyFallbackRead: true });
    base.setItem("burg.demo", "guest-entered");

    setAuthUid(null);
    expect(storage.getItem("burg.demo")).toBe("guest-entered");
    expect(base.getItem("burg.demo")).toBe("guest-entered");
  });

  it("readScopedPersisted: fallback hands off once and consumes", () => {
    const base = window.localStorage;
    base.setItem(
      "burg.checkout",
      JSON.stringify({ state: { orderNotes: "guest note" }, version: 4 }),
    );
    const parse = (s: Record<string, unknown>) => String(s.orderNotes ?? "");

    expect(readScopedPersisted("burg.checkout", "u1", parse, "", true)).toBe("guest note");
    expect(base.getItem("burg.checkout")).toBeNull();
    expect(readScopedPersisted("burg.checkout", "u2", parse, "", true)).toBe("");
  });

  it("readScopedPersisted: scoped hit leaves the legacy row untouched", () => {
    const base = window.localStorage;
    base.setItem("burg.checkout", JSON.stringify({ state: { orderNotes: "guest" }, version: 4 }));
    base.setItem(
      "burg.checkout::u1",
      JSON.stringify({ state: { orderNotes: "u1 note" }, version: 4 }),
    );
    const parse = (s: Record<string, unknown>) => String(s.orderNotes ?? "");

    expect(readScopedPersisted("burg.checkout", "u1", parse, "", true)).toBe("u1 note");
    expect(base.getItem("burg.checkout")).toContain("guest");
  });
});
