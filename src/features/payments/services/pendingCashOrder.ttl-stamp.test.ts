/** @vitest-environment jsdom */
/**
 * Regression: TTL expiry trusted ONLY a positive numeric `createdAtMs`. An
 * explicitly never-sent attempt whose stamp was missing, non-numeric, or
 * far-future therefore never expired in `readPendingCashOrder` /
 * `peekPendingCashOrder` and could be replayed/block its basket for ever.
 * Expiry must fall back to `updatedAtMs`, and a never-sent record with no
 * trustworthy stamp must expire — while unknown-send legacy records survive.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/features/auth/utils/scopedPersistence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/auth/utils/scopedPersistence")>()),
  currentScopedUid: () => "uid_ttl_stamp",
}));
import { scopedStorageKey } from "@/features/auth/utils/scopedPersistence";
import {
  PENDING_CASH_ORDER_BASE_KEY,
  PENDING_CASH_ORDER_TTL_MS,
  clearPendingCashOrder,
  peekPendingCashOrder,
  readPendingCashOrder,
  savePendingCashOrder,
} from "@/features/payments/services/pendingCashOrder";

const REQUEST = {
  orderId: "ord_stamp",
  storeId: "s1",
  orderType: "takeaway" as const,
  items: [{ productId: "p1", quantity: 1 }],
  expectedTotalPaise: 5000,
};

const key = () => scopedStorageKey(PENDING_CASH_ORDER_BASE_KEY, "uid_ttl_stamp");

function saveMutated(mutate: (raw: Record<string, unknown>) => void): void {
  savePendingCashOrder("attempt_stamp", "ord_stamp", REQUEST as never);
  const raw = JSON.parse(localStorage.getItem(key())!) as Record<string, unknown>;
  mutate(raw);
  localStorage.setItem(key(), JSON.stringify(raw));
}

beforeEach(() => {
  localStorage.clear();
  clearPendingCashOrder();
});

describe("pending cash TTL stamp validation", () => {
  it("expires a never-sent attempt with no trustworthy stamp, in read and peek", () => {
    saveMutated((raw) => {
      delete raw.createdAtMs;
      delete raw.updatedAtMs;
    });
    expect(peekPendingCashOrder()).toBeNull();
    expect(readPendingCashOrder()).toBeNull();
    expect(localStorage.getItem(key())).toBeNull();
  });

  it("falls back to an aged updatedAtMs when createdAtMs is corrupt", () => {
    saveMutated((raw) => {
      raw.createdAtMs = "not-a-timestamp";
      raw.updatedAtMs = Date.now() - PENDING_CASH_ORDER_TTL_MS - 5_000;
    });
    expect(readPendingCashOrder()).toBeNull();
    expect(localStorage.getItem(key())).toBeNull();
  });

  it("does not let a far-future createdAtMs make a never-sent attempt immortal", () => {
    saveMutated((raw) => {
      raw.createdAtMs = Date.now() + PENDING_CASH_ORDER_TTL_MS * 100;
      raw.updatedAtMs = Date.now() - PENDING_CASH_ORDER_TTL_MS - 5_000;
    });
    expect(peekPendingCashOrder()).toBeNull();
    expect(readPendingCashOrder()).toBeNull();
  });

  it("keeps a fresh never-sent attempt whose only stamp is a recent updatedAtMs", () => {
    saveMutated((raw) => {
      delete raw.createdAtMs;
      raw.updatedAtMs = Date.now();
    });
    expect(readPendingCashOrder()?.orderId).toBe("ord_stamp");
    expect(peekPendingCashOrder()?.orderId).toBe("ord_stamp");
  });

  it("still preserves a legacy unknown-send record with no trustworthy stamp", () => {
    saveMutated((raw) => {
      delete raw.sent;
      delete raw.createdAtMs;
      delete raw.updatedAtMs;
    });
    expect(readPendingCashOrder()?.orderId).toBe("ord_stamp");
    expect(localStorage.getItem(key())).not.toBeNull();
  });
});
