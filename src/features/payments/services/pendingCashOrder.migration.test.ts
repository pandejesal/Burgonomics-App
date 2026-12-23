/** @vitest-environment jsdom */
import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/features/auth/utils/scopedPersistence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/auth/utils/scopedPersistence")>()),
  currentScopedUid: () => "uid_migration",
}));
import { scopedStorageKey } from "@/features/auth/utils/scopedPersistence";
import { PENDING_CASH_ORDER_BASE_KEY, readPendingCashOrder } from "./pendingCashOrder";

const oldBase = ["burg", "pendingCashOrder", "v1"].join(".");
const record = {
  uid: "uid_migration",
  attemptId: "attempt_old",
  orderId: "ord_old",
  confirmed: false,
  // A live (unexpired) attempt: the TTL gate added in A6-c11 item 1 must not be
  // what this migration case exercises.
  createdAtMs: Date.now(),
  updatedAtMs: Date.now(),
  request: {
    orderId: "ord_old",
    storeId: "store_1",
    orderType: "takeaway",
    items: [{ productId: "p1", quantity: 1 }],
    expectedTotalPaise: 10900,
  },
};
beforeEach(() => localStorage.clear());

describe("pending cash key migration", () => {
  it("moves the old account-scoped record once and preserves recovery", () => {
    const oldKey = scopedStorageKey(oldBase, "uid_migration");
    const newKey = scopedStorageKey(PENDING_CASH_ORDER_BASE_KEY, "uid_migration");
    localStorage.setItem(oldKey, JSON.stringify(record));
    expect(readPendingCashOrder()?.orderId).toBe("ord_old");
    expect(localStorage.getItem(newKey)).toBe(JSON.stringify(record));
    expect(localStorage.getItem(oldKey)).toBeNull();
    // The old key is gone, so every later recovery reads only the new key.
    expect(readPendingCashOrder()?.attemptId).toBe("attempt_old");
    expect(localStorage.getItem(oldKey)).toBeNull();
  });

  it("keeps the legacy record when the copy cannot be written (quota)", () => {
    const oldKey = scopedStorageKey(oldBase, "uid_migration");
    const newKey = scopedStorageKey(PENDING_CASH_ORDER_BASE_KEY, "uid_migration");
    localStorage.setItem(oldKey, JSON.stringify(record));
    const deny = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("quota", "QuotaExceededError");
    });
    try {
      // Recovery still reports the intent from the legacy key.
      expect(readPendingCashOrder()?.orderId).toBe("ord_old");
    } finally {
      deny.mockRestore();
    }
    // The only replay record must NOT be deleted when its copy failed.
    expect(localStorage.getItem(oldKey)).toBe(JSON.stringify(record));
    expect(localStorage.getItem(newKey)).toBeNull();
    // Once storage works again the copy lands and the legacy row retires.
    expect(readPendingCashOrder()?.orderId).toBe("ord_old");
    expect(localStorage.getItem(newKey)).toBe(JSON.stringify(record));
    expect(localStorage.getItem(oldKey)).toBeNull();
  });
});
