/** @vitest-environment jsdom */
import { beforeEach, describe, expect, it } from "vitest";
import { configureAuthUidSource } from "@/features/auth/utils/scopedPersistence";
import {
  usePaymentStore,
  persistPaymentReconciliation,
  hydratePaymentReconciliation,
  loadPaymentReconciliation,
  computeBasketHash,
  isBasketEmpty,
  isPaidBasketGuardActive,
  releaseStalePaidBasketGuard,
} from "./paymentStore";

let uid: string | null = null;
let notify: (state: { user: { id: string } | null }) => void;
configureAuthUidSource({
  getUid: () => uid,
  subscribe: (listener) => {
    notify = listener;
    return () => {};
  },
});
function authenticate(next: string | null) {
  uid = next;
  notify({ user: next ? { id: next } : null });
}

const UID = "cust_paid_guard";
const paidLines = [
  {
    productId: "p1",
    storeId: "store-A",
    name: "Test Burger",
    quantity: 1,
    unitPrice: 199,
    modifiers: [],
    availability: "available" as const,
  },
];
const paidHash = () => computeBasketHash(paidLines, null);

function seedFinalizedGuard() {
  persistPaymentReconciliation(UID, {
    internalOrderId: "ord_paid",
    gatewayOrderId: "order_rzp_1",
    reason: "PAYMENT_SYNC_PENDING",
    basketHash: paidHash(),
    finalizedOrderId: "ord_paid",
  });
  hydratePaymentReconciliation(UID);
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  authenticate(null);
  usePaymentStore.getState().reset();
  authenticate(UID);
});

describe("computeBasketHash", () => {
  it("is stable for the same basket and ignores lineId", () => {
    const again = [{ ...paidLines[0], lineId: "some-other-line-id" }];
    expect(computeBasketHash(again, null)).toBe(paidHash());
  });

  it("changes with quantity, product and promo", () => {
    expect(computeBasketHash([{ ...paidLines[0], quantity: 2 }], null)).not.toBe(paidHash());
    expect(computeBasketHash([{ ...paidLines[0], productId: "p2" }], null)).not.toBe(paidHash());
    expect(computeBasketHash(paidLines, "SAVE10")).not.toBe(paidHash());
  });
});

describe("paid basket guard release", () => {
  it("keeps blocking while the live cart is still the paid basket", () => {
    seedFinalizedGuard();
    expect(usePaymentStore.getState().reconciliationPending).toBe(true);
    expect(
      isPaidBasketGuardActive(loadPaymentReconciliation(UID), paidHash(), false),
    ).toBe(true);
    expect(releaseStalePaidBasketGuard(UID, paidHash(), false)).toBe(false);
    expect(loadPaymentReconciliation(UID)?.finalizedOrderId).toBe("ord_paid");
    expect(usePaymentStore.getState().reconciliationPending).toBe(true);
  });

  it("releases when the cart changed to a different basket", () => {
    seedFinalizedGuard();
    const newHash = computeBasketHash([{ ...paidLines[0], productId: "p2" }], null);
    expect(releaseStalePaidBasketGuard(UID, newHash, false)).toBe(true);
    expect(loadPaymentReconciliation(UID)).toBeNull();
    expect(usePaymentStore.getState().reconciliationPending).toBe(false);
  });

  it("releases when the cart was cleared", () => {
    seedFinalizedGuard();
    expect(isBasketEmpty([])).toBe(true);
    expect(releaseStalePaidBasketGuard(UID, computeBasketHash([], null), true)).toBe(true);
    expect(loadPaymentReconciliation(UID)).toBeNull();
  });

  it("never releases an unresolved (non-finalized) record on basket change", () => {
    persistPaymentReconciliation(UID, {
      internalOrderId: "ord_1",
      gatewayOrderId: "order_rzp_1",
      reason: "PAYMENT_SYNC_PENDING",
      basketHash: paidHash(),
    });
    hydratePaymentReconciliation(UID);
    const newHash = computeBasketHash([{ ...paidLines[0], quantity: 3 }], null);
    expect(releaseStalePaidBasketGuard(UID, newHash, false)).toBe(false);
    expect(loadPaymentReconciliation(UID)).not.toBeNull();
  });

  it("never releases a legacy record with no basket hash", () => {
    persistPaymentReconciliation(UID, {
      internalOrderId: "ord_old",
      gatewayOrderId: "order_rzp_old",
      reason: "PAYMENT_SYNC_PENDING",
      finalizedOrderId: "ord_old",
    });
    expect(releaseStalePaidBasketGuard(UID, paidHash(), false)).toBe(false);
    expect(loadPaymentReconciliation(UID)?.finalizedOrderId).toBe("ord_old");
  });
});
