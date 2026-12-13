/** @vitest-environment jsdom */
/**
 * P2 regression: isCurrentScopeKey knew only `::uid`, so dot/colon/semicolon
 * rows of other accounts leaked into a scope's clear/enumeration; and
 * readScopedPersisted removed the legacy row before parsing, so a corrupt
 * payload lost the guest handoff data.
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

const SUFFIXES = ["::", ":", ".", ";"] as const;

const seedAllForms = (base: string, uid: string) => {
  for (const suffix of SUFFIXES) window.localStorage.setItem(`${base}${suffix}${uid}`, uid);
};

beforeEach(() => {
  window.localStorage.clear();
  setAuthUid(null);
});

describe("isCurrentScopeKey matches every suffix form", () => {
  it("signed-in scope enumerates and clears only its own rows in all forms", () => {
    const base = window.localStorage;
    seedAllForms("burg.demo", "u1");
    seedAllForms("burg.demo", "u2");
    base.setItem("burg.demo", "guest");
    base.setItem("burg.device_token", "fcm-token");

    const storage = scopedNamespacedStorage(base);
    setAuthUid("u1");
    expect(storage.length).toBe(4);
    expect([0, 1, 2, 3].map((i) => storage.key(i)).sort()).toEqual(
      SUFFIXES.map((s) => `burg.demo${s}u1`).sort(),
    );

    storage.clear();
    for (const suffix of SUFFIXES) {
      expect(base.getItem(`burg.demo${suffix}u1`)).toBeNull();
      expect(base.getItem(`burg.demo${suffix}u2`)).toBe("u2");
    }
    expect(base.getItem("burg.demo")).toBe("guest");
    expect(base.getItem("burg.device_token")).toBe("fcm-token");
  });

  it("guest scope owns unscoped rows only and preserves every signed-in form", () => {
    const base = window.localStorage;
    seedAllForms("burg.demo", "u2");
    base.setItem("burg.notifPrefs.v1.u2", "prefs");
    base.setItem("burgonomics_customer_tickets.u2", "tickets");
    base.setItem("burg.demo", "guest");
    base.setItem("burg.device_token", "fcm-token");

    const storage = scopedNamespacedStorage(base);
    setAuthUid(null);
    expect(storage.length).toBe(2);
    expect([storage.key(0), storage.key(1)].sort()).toEqual([
      "burg.demo",
      "burg.device_token",
    ]);

    storage.clear();
    expect(base.getItem("burg.demo")).toBeNull();
    expect(base.getItem("burg.device_token")).toBeNull();
    for (const suffix of SUFFIXES) {
      expect(base.getItem(`burg.demo${suffix}u2`)).toBe("u2");
    }
    expect(base.getItem("burg.notifPrefs.v1.u2")).toBe("prefs");
    expect(base.getItem("burgonomics_customer_tickets.u2")).toBe("tickets");
  });
});

describe("readScopedPersisted removes the legacy row only after a successful parse", () => {
  const parse = (s: Record<string, unknown>) => String(s.orderNotes ?? "");

  it("keeps a corrupt legacy payload and returns empty", () => {
    const base = window.localStorage;
    base.setItem("burg.checkout", "{not json");

    expect(readScopedPersisted("burg.checkout", "u1", parse, "", true)).toBe("");
    expect(base.getItem("burg.checkout")).toBe("{not json");
  });

  it("keeps a legacy payload without a state object", () => {
    const base = window.localStorage;
    base.setItem("burg.checkout", JSON.stringify({ version: 4 }));

    expect(readScopedPersisted("burg.checkout", "u1", parse, "", true)).toBe("");
    expect(base.getItem("burg.checkout")).toContain("version");
  });

  it("keeps the legacy row when the parse callback throws", () => {
    const base = window.localStorage;
    base.setItem(
      "burg.checkout",
      JSON.stringify({ state: { orderNotes: "guest note" }, version: 4 }),
    );

    expect(
      readScopedPersisted(
        "burg.checkout",
        "u1",
        () => {
          throw new Error("bad shape");
        },
        "",
        true,
      ),
    ).toBe("");
    expect(base.getItem("burg.checkout")).toContain("guest note");
  });

  it("removes the legacy row after a successful parse", () => {
    const base = window.localStorage;
    base.setItem(
      "burg.checkout",
      JSON.stringify({ state: { orderNotes: "guest note" }, version: 4 }),
    );

    expect(readScopedPersisted("burg.checkout", "u1", parse, "", true)).toBe("guest note");
    expect(base.getItem("burg.checkout")).toBeNull();
  });
});
