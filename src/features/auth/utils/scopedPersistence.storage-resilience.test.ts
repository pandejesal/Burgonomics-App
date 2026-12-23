/** @vitest-environment jsdom */
/**
 * Storage resilience (customer offline/persistence audit).
 *
 * zustand's `persist` writes synchronously inside `set()`, so a quota or a
 * blocked-storage error used to escape the React event handler that triggered
 * the store action (error boundaries do not catch those), and a listener that
 * threw in `configureAuthUidSource` stopped the REMAINING stores from
 * re-scoping on an account switch (leaving the previous account's in-memory
 * rows visible).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  browserOrMemoryStorage,
  configureAuthUidSource,
  onAuthUidChange,
} from "./scopedPersistence";

function throwingGetterWindow(): void {
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    get() {
      throw new DOMException("denied", "SecurityError");
    },
  });
}

const realLocalStorage = window.localStorage;

afterEach(() => {
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    get: () => realLocalStorage,
  });
  vi.restoreAllMocks();
});

describe("browserOrMemoryStorage", () => {
  it("falls back to memory when the localStorage property access throws", () => {
    throwingGetterWindow();
    const storage = browserOrMemoryStorage();
    expect(() => storage.setItem("burg.probe", "1")).not.toThrow();
    expect(storage.getItem("burg.probe")).toBe("1");
    expect(storage.length).toBe(1);
  });

  it("never throws when a write is rejected by quota, and the value stays readable", () => {
    const denyWrites = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("quota", "QuotaExceededError");
    });
    const storage = browserOrMemoryStorage();
    expect(() => storage.setItem("burg.cart", "payload")).not.toThrow();
    expect(storage.getItem("burg.cart")).toBe("payload");
    denyWrites.mockRestore();
  });

  it("never throws when a read is rejected, returning the mirrored value", () => {
    const storage = browserOrMemoryStorage();
    storage.setItem("burg.orders", "first");
    const denyReads = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
    expect(() => storage.getItem("burg.orders")).not.toThrow();
    expect(storage.getItem("burg.orders")).toBe("first");
    denyReads.mockRestore();
  });

  it("removes a key from the mirror even when the backing store refuses", () => {
    const storage = browserOrMemoryStorage();
    storage.setItem("burg.addresses", "rows");
    const denyRemovals = vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
    expect(() => storage.removeItem("burg.addresses")).not.toThrow();
    expect(storage.getItem("burg.addresses")).toBeNull();
    denyRemovals.mockRestore();
  });
});

describe("uid listener isolation", () => {
  it("re-scopes every registered store even when an earlier listener throws", () => {
    const seen: Array<string | null> = [];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const unsubscribeBoom = onAuthUidChange(() => {
      throw new Error("quota during re-scope write");
    });
    const unsubscribeRecord = onAuthUidChange((uid) => {
      seen.push(uid);
    });
    try {
      configureAuthUidSource({
        getUid: () => "uid_isolation",
        subscribe: () => () => {},
      });
      // The throwing listener must not prevent the later store from adopting
      // the new identity's scope.
      expect(seen).toEqual(["uid_isolation"]);
      expect(warn).toHaveBeenCalled();
    } finally {
      unsubscribeBoom();
      unsubscribeRecord();
      warn.mockRestore();
    }
  });
});
