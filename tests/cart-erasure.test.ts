/**
 * Owner-aware cart erasure.
 *
 * The cart lives at ONE bare key (`burg.cart`) so a guest cart can survive
 * sign-in, which means the uid-suffix sweep can never match it. The account
 * erasure now attributes that row by the `authoringUid` inside its zustand
 * envelope and removes it ONLY on an exact match: another account's cart, a
 * guest cart, and a legacy/unowned payload are never touched.
 *
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("firebase/firestore", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, doc: vi.fn((...a: unknown[]) => a), getDoc: vi.fn() };
});

import {
  readPendingPurge,
  purgeScopedLocalCaches,
  retryPendingPurge,
} from "../src/features/auth/utils/scopedPersistence";
import { CART_STORAGE_KEY } from "../src/features/cart/state/cartPersistence";

const A = "uid_cart_a";
const B = "uid_cart_b";

const envelope = (owner: string | null | undefined, lines: unknown[] = [{ id: "l1" }]) =>
  JSON.stringify({
    state: {
      storeId: "s1",
      lines,
      promo: null,
      priceLockExpiresAt: null,
      ...(owner === undefined ? {} : { authoringUid: owner }),
    },
    version: 6,
  });

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe("cart erasure attribution", () => {
  it("removes a cart authored by the deleted uid and reports the key", () => {
    window.localStorage.setItem(CART_STORAGE_KEY, envelope(A));
    const removed = purgeScopedLocalCaches(A);
    expect(removed).toContain(CART_STORAGE_KEY);
    expect(window.localStorage.getItem(CART_STORAGE_KEY)).toBeNull();
  });

  it("never touches another account's cart", () => {
    window.localStorage.setItem(CART_STORAGE_KEY, envelope(B));
    const removed = purgeScopedLocalCaches(A);
    expect(removed).not.toContain(CART_STORAGE_KEY);
    expect(window.localStorage.getItem(CART_STORAGE_KEY)).toBe(envelope(B));
  });

  it("never touches a guest-authored cart", () => {
    window.localStorage.setItem(CART_STORAGE_KEY, envelope(null));
    purgeScopedLocalCaches(A);
    expect(window.localStorage.getItem(CART_STORAGE_KEY)).not.toBeNull();
  });

  it("never touches legacy/unowned or malformed payloads", () => {
    window.localStorage.setItem(CART_STORAGE_KEY, envelope(undefined));
    purgeScopedLocalCaches(A);
    expect(window.localStorage.getItem(CART_STORAGE_KEY)).not.toBeNull();

    window.localStorage.setItem(CART_STORAGE_KEY, "{not json");
    purgeScopedLocalCaches(A);
    expect(window.localStorage.getItem(CART_STORAGE_KEY)).toBe("{not json");
  });

  it("honours the legacy ownerUid alias", () => {
    window.localStorage.setItem(
      CART_STORAGE_KEY,
      JSON.stringify({ state: { ownerUid: A, lines: [{ id: "l1" }] }, version: 5 }),
    );
    const removed = purgeScopedLocalCaches(A);
    expect(removed).toContain(CART_STORAGE_KEY);
    expect(window.localStorage.getItem(CART_STORAGE_KEY)).toBeNull();
  });

  it("keeps the pending-purge marker when the removal cannot persist, then clears it on retry", () => {
    window.localStorage.setItem(CART_STORAGE_KEY, envelope(A));
    const original = Storage.prototype.removeItem;
    const spy = vi.spyOn(Storage.prototype, "removeItem").mockImplementation(function (
      this: Storage,
      key: string,
    ) {
      if (key === CART_STORAGE_KEY) throw new Error("quota frozen");
      return original.call(this, key);
    });

    purgeScopedLocalCaches(A);
    // Storage rejected the removal, so the erasure is NOT verified gone.
    expect(readPendingPurge()?.uids ?? []).toContain(A);
    expect(window.localStorage.getItem(CART_STORAGE_KEY)).not.toBeNull();

    spy.mockRestore();
    retryPendingPurge();
    expect(window.localStorage.getItem(CART_STORAGE_KEY)).toBeNull();
    expect(readPendingPurge()?.uids ?? []).not.toContain(A);
  });

  it("a retry for A never removes B's cart and still clears A's marker", () => {
    window.localStorage.setItem(CART_STORAGE_KEY, envelope(B));
    window.localStorage.setItem("burg.cart::uid_cart_a", envelope(A));
    purgeScopedLocalCaches(A);
    // The scoped row was removed; B's cart remains and is not A's data, so the
    // purge is verified complete for A (marker cleared, not left pinned).
    retryPendingPurge();
    expect(window.localStorage.getItem(CART_STORAGE_KEY)).toBe(envelope(B));
    expect(readPendingPurge()?.uids ?? []).not.toContain(A);
  });
});
