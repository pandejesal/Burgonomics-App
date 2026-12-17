/** @vitest-environment jsdom */
/**
 * Erasure-purge omissions from the mobile audit:
 *  - `burg.search` (recent searches, `burg.search::<uid>`) was missing from
 *    USER_SCOPED_CACHE_KEYS, so a deleted account's searches survived.
 *  - The payment verify-claim guard writes `${base}:${uid}:${scope}` rows;
 *    the exact suffix forms in the purge never matched the `:scope` tail,
 *    so those rows survived too. The purge must prefix-sweep them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("firebase/firestore", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, doc: vi.fn((...a: unknown[]) => a), getDoc: vi.fn() };
});

import {
  purgeScopedLocalCaches,
  retryPendingPurge,
  USER_SCOPED_CACHE_KEYS,
  writePendingPurge,
} from "../src/features/auth/utils/scopedPersistence";
import { PAYMENT_VERIFY_CLAIM_BASE_KEY } from "../src/features/payments/utils/paymentVerifyClaim";

const UID = "uid_deleted_audit";
const OTHER = "uid_other_audit";

beforeEach(() => {
  window.localStorage.clear();
});
afterEach(() => {
  window.localStorage.clear();
});

describe("erasure purge audit additions", () => {
  it("lists burg.search and the payment verify-claim base key", () => {
    expect(USER_SCOPED_CACHE_KEYS).toContain("burg.search");
    expect(USER_SCOPED_CACHE_KEYS).toContain(PAYMENT_VERIFY_CLAIM_BASE_KEY);
  });

  it("purges burg.search::<uid> but keeps the other account's searches", () => {
    window.localStorage.setItem(`burg.search::${UID}`, JSON.stringify(["biryani"]));
    window.localStorage.setItem(`burg.search::${OTHER}`, JSON.stringify(["pizza"]));

    const removed = purgeScopedLocalCaches(UID);

    expect(removed).toContain(`burg.search::${UID}`);
    expect(window.localStorage.getItem(`burg.search::${UID}`)).toBeNull();
    expect(window.localStorage.getItem(`burg.search::${OTHER}`)).not.toBeNull();
  });

  it("prefix-sweeps payment verify-claim rows for the uid only", () => {
    const mineA = `${PAYMENT_VERIFY_CLAIM_BASE_KEY}:${UID}:order_1`;
    const mineB = `${PAYMENT_VERIFY_CLAIM_BASE_KEY}:${UID}:anon`;
    const theirs = `${PAYMENT_VERIFY_CLAIM_BASE_KEY}:${OTHER}:order_1`;
    // A uid that merely starts with ours must not be swept.
    const lookalike = `${PAYMENT_VERIFY_CLAIM_BASE_KEY}:${UID}2:order_1`;
    window.localStorage.setItem(mineA, "claim-a");
    window.localStorage.setItem(mineB, "claim-b");
    window.localStorage.setItem(theirs, "other-claim");
    window.localStorage.setItem(lookalike, "lookalike-claim");

    const removed = purgeScopedLocalCaches(UID);

    expect(removed).toContain(mineA);
    expect(removed).toContain(mineB);
    expect(window.localStorage.getItem(mineA)).toBeNull();
    expect(window.localStorage.getItem(mineB)).toBeNull();
    expect(window.localStorage.getItem(theirs)).toBe("other-claim");
    expect(window.localStorage.getItem(lookalike)).toBe("lookalike-claim");
  });

  it("retries the prefix sweep from the pending-purge marker at next boot", () => {
    const mine = `${PAYMENT_VERIFY_CLAIM_BASE_KEY}:${UID}:order_9`;
    window.localStorage.setItem(mine, "claim");
    writePendingPurge(UID);

    const removed = retryPendingPurge();

    expect(removed).toContain(mine);
    expect(window.localStorage.getItem(mine)).toBeNull();
  });
});
