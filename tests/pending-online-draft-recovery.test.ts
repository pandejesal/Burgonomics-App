/** @vitest-environment jsdom */
import { beforeEach, describe, expect, it } from "vitest";
import {
  configureAuthUidSource,
  scopedStorageKey,
} from "../src/features/auth/utils/scopedPersistence";
import {
  PENDING_ONLINE_DRAFT_BASE_KEY,
  claimPendingOnlineDraft,
  clearUnreadablePendingOnlineDraft,
  readPendingOnlineDraft,
} from "../src/features/payments/services/pendingOnlineDraft";
import type { OnlineDraftRequest } from "../src/features/payments/services/onlineDraftService";

let uid = "cust_a";
configureAuthUidSource({
  getUid: () => uid,
  subscribe: () => () => undefined,
});

const request = (): OnlineDraftRequest => ({
  orderId: "ord_a",
  attemptId: "attempt_a",
  storeId: "store_a",
  orderType: "delivery",
  addressId: "addr_a",
  items: [{ productId: "p1", quantity: 1 }],
});

const keyFor = (value: string) => scopedStorageKey(PENDING_ONLINE_DRAFT_BASE_KEY, value);

function seedRecord(overrides: Record<string, unknown> = {}): void {
  const record = {
    uid: "cust_a",
    attemptId: "attempt_a",
    orderId: "ord_a",
    createdAtMs: 1,
    updatedAtMs: 1,
    request: {
      orderId: "ord_a",
      attemptId: "attempt_a",
      storeId: "store_a",
      orderType: "delivery",
      items: [{ productId: "p1", quantity: 1 }],
    },
    ...overrides,
  };
  window.localStorage.setItem(keyFor("cust_a"), JSON.stringify(record));
}

beforeEach(() => {
  window.localStorage.clear();
  uid = "cust_a";
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: { request: async (_key: string, callback: () => unknown) => callback() },
  });
});

describe("pending online draft recovery regressions", () => {
  it("fails closed when locks.request rejects without running the callback", async () => {
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: {
        request: async () => {
          throw new Error("lock unavailable");
        },
      },
    });
    await expect(
      claimPendingOnlineDraft("cust_a", "attempt_a", request()),
    ).rejects.toMatchObject({ code: "ONLINE_DRAFT_LOCK_UNAVAILABLE" });
    expect(readPendingOnlineDraft()).toBeNull();
  });

  it("fails closed when locks.request throws synchronously", async () => {
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: {
        request: () => {
          throw new TypeError("locks unavailable");
        },
      },
    });
    await expect(
      claimPendingOnlineDraft("cust_a", "attempt_a", request()),
    ).rejects.toMatchObject({ code: "ONLINE_DRAFT_LOCK_UNAVAILABLE" });
    expect(readPendingOnlineDraft()).toBeNull();
  });

  it("does not mask a claim failure raised under a granted lock", async () => {
    await expect(
      claimPendingOnlineDraft("cust_b", "attempt_a", request()),
    ).rejects.toThrow(/account changed/);
    expect(readPendingOnlineDraft()).toBeNull();
    expect(window.localStorage.getItem(keyFor("cust_a"))).toBeNull();
  });

  it("treats a record missing replay-critical request fields as unreadable and clearable", async () => {
    seedRecord({
      request: { orderId: "ord_a", attemptId: "attempt_a" },
    });
    expect(() => readPendingOnlineDraft()).toThrow(/Cannot recover/);
    // The corrupt record must be recoverable, not forever-false "healthy".
    expect(clearUnreadablePendingOnlineDraft()).toBe(true);
    expect(readPendingOnlineDraft()).toBeNull();
    const fresh = await claimPendingOnlineDraft("cust_a", "attempt_fresh", request());
    expect(fresh.orderId).toBe("ord_a");
  });

  it("treats a record whose inner request identity disagrees with the envelope as unreadable", () => {
    seedRecord({
      request: {
        orderId: "ord_other",
        attemptId: "attempt_a",
        storeId: "store_a",
        orderType: "delivery",
        items: [{ productId: "p1", quantity: 1 }],
      },
    });
    expect(() => readPendingOnlineDraft()).toThrow(/Cannot recover/);
    expect(clearUnreadablePendingOnlineDraft()).toBe(true);
  });

  it("treats malformed items as unreadable", () => {
    seedRecord({
      request: {
        orderId: "ord_a",
        attemptId: "attempt_a",
        storeId: "store_a",
        orderType: "delivery",
        items: [{ quantity: 1 }],
      },
    });
    expect(() => readPendingOnlineDraft()).toThrow(/Cannot recover/);
    expect(clearUnreadablePendingOnlineDraft()).toBe(true);
  });

  it("treats a record stamped with another account's uid as unreadable under this account's key", () => {
    seedRecord({ uid: "cust_b" });
    expect(() => readPendingOnlineDraft()).toThrow(/Cannot recover/);
    expect(clearUnreadablePendingOnlineDraft()).toBe(true);
    expect(readPendingOnlineDraft()).toBeNull();
  });
});
