import { describe, it, expect, vi, beforeEach } from "vitest";

const fixture = vi.hoisted(() => ({
  currentUser: { uid: "uid_1" },
  serverDoc: null as Record<string, any> | null,
  getDoc: vi.fn(),
}));

vi.mock("@/core/config/firebase", () => ({
  auth: {
    get currentUser() {
      return fixture.currentUser;
    },
    authStateReady: () => Promise.resolve(),
  },
  db: { kind: "db" },
}));

vi.mock("firebase/firestore", () => ({
  doc: (_db: unknown, path: string, id: string) => ({ path, id }),
  getDoc: (ref: unknown) => fixture.getDoc(ref),
  // finalizePaidOrder/markPaymentFailed require a guaranteed server read.
  getDocFromServer: (ref: unknown) => fixture.getDoc(ref),
}));

import { ordersService } from "./ordersService";

const serverPaidDoc = () => ({
  customerId: "uid_1",
  userId: "uid_1",
  shortCode: "BG-EVID",
  status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
  fulfillment: "delivery",
  store: { id: "s1", name: "Outlet", address: "Ahmedabad", area: "", city: "", phone: "" },
  items: [{ name: "Veg Burger", quantity: 1, unitPrice: 268 }],
  totals: { subtotal: 268, taxes: 10.19, deliveryFee: 45, grandTotal: 259 },
  pricing: { foodSubtotal: 268, deliveryFee: 45, grandTotal: 259, discount: 54 },
  placedAt: "2026-11-22T10:00:00Z",
  paymentStatus: "completed",
  payment: {
    method: "upi",
    label: "Paid Online",
    status: "completed",
    capturedAmountPaise: 25900,
    razorpayPaymentId: "pay_1",
    verifiedAt: "2026-11-22T10:00:05Z",
  },
});

describe("M8 r2 — checkout finalisation keeps server payment evidence", () => {
  beforeEach(() => {
    fixture.currentUser = { uid: "uid_1" };
    fixture.serverDoc = null;
    fixture.getDoc.mockReset();
    fixture.getDoc.mockImplementation(() =>
      Promise.resolve({ exists: () => true, data: () => fixture.serverDoc }),
    );
  });

  it("2a. finalizePaidOrder preserves the nested capturedAmountPaise", async () => {
    fixture.serverDoc = serverPaidDoc();
    const res = await ordersService.finalizePaidOrder({
      confirmedOrderId: "ord_evidence",
      expectedTransactionId: "pay_1",
    });

    expect(res.success).toBe(true);
    const payment = ((res as any)?.data as any)?.payment ?? {};
    expect(payment.capturedAmountPaise).toBe(25900);
    expect(payment.status).toBe("paid");
    expect(payment.transactionId).toBe("pay_1");
  });
});

/**
 * W24-R1 F01: both customer-facing money paths must apply the SAME canonical
 * ownership contract as firestore.rules orderBelongsToCaller and the server's
 * orderOwnership: customerId owns the doc; userId is a fallback only while
 * customerId is absent/empty; a disagreeing alias never owns it. Requiring
 * EVERY identity field to equal the caller locked the canonical owner out of a
 * guest-migrated {customerId: A, userId: B, originalCustomerId: B} order after
 * payment (payment.tsx parked it as PAYMENT_SYNC_PENDING).
 */
const failedServerDoc = () => ({
  customerId: "uid_1",
  userId: "uid_1",
  shortCode: "BG-FAIL",
  status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
  fulfillment: "delivery",
  store: { id: "s1", name: "Outlet" },
  items: [{ name: "Veg Burger", quantity: 1, unitPrice: 268 }],
  totals: { grandTotal: 259 },
  placedAt: "2026-11-22T10:00:00Z",
  paymentStatus: "failed",
  payment: { method: "upi", label: "Paid Online", status: "failed" },
});

const MIGRATED = {
  customerId: "uid_owner_a",
  userId: "uid_legacy_b",
  originalCustomerId: "uid_legacy_b",
};

describe("W24-R1 F01 — canonical owner binding in the money paths", () => {
  it("finalize: the canonical customerId finalizes a guest-migrated order", async () => {
    fixture.currentUser = { uid: "uid_owner_a" };
    fixture.serverDoc = { ...serverPaidDoc(), ...MIGRATED };

    const res = await ordersService.finalizePaidOrder({ confirmedOrderId: "ord_w24_finalize_a" });
    expect(res.success).toBe(true);
  });

  it("finalize: the stale userId alias is refused (NOT_OWNER)", async () => {
    fixture.currentUser = { uid: "uid_legacy_b" };
    fixture.serverDoc = { ...serverPaidDoc(), ...MIGRATED };

    const res = await ordersService.finalizePaidOrder({ confirmedOrderId: "ord_w24_finalize_b" });
    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error.code).toBe("NOT_OWNER");
  });

  it("finalize: a legacy userId-only doc finalizes for that uid", async () => {
    fixture.currentUser = { uid: "uid_legacy_b" };
    const doc: Record<string, any> = serverPaidDoc();
    delete doc.customerId;
    doc.userId = "uid_legacy_b";
    fixture.serverDoc = doc;

    const res = await ordersService.finalizePaidOrder({
      confirmedOrderId: "ord_w24_finalize_legacy",
    });
    expect(res.success).toBe(true);
  });

  it("finalize: a doc with no identity fields fails the shape check", async () => {
    const doc: Record<string, any> = serverPaidDoc();
    delete doc.customerId;
    delete doc.userId;
    fixture.serverDoc = doc;

    const res = await ordersService.finalizePaidOrder({
      confirmedOrderId: "ord_w24_finalize_noowner",
    });
    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error.code).toBe("SERVER_DOC_SHAPE_INVALID");
  });

  it("markPaymentFailed: the canonical customerId owns a migrated doc; the alias is refused", async () => {
    fixture.serverDoc = { ...failedServerDoc(), ...MIGRATED };

    fixture.currentUser = { uid: "uid_owner_a" };
    const owned = await ordersService.markPaymentFailed("ord_w24_failed_migrated");
    expect(owned.success).toBe(true);

    fixture.currentUser = { uid: "uid_legacy_b" };
    const refused = await ordersService.markPaymentFailed("ord_w24_failed_migrated");
    expect(refused.success).toBe(false);
    if (refused.success) return;
    expect(refused.error.code).toBe("NOT_OWNER");
  });

  it("markPaymentFailed: a legacy userId-only doc is owned by that uid", async () => {
    fixture.currentUser = { uid: "uid_legacy_b" };
    const doc: Record<string, any> = failedServerDoc();
    delete doc.customerId;
    doc.userId = "uid_legacy_b";
    fixture.serverDoc = doc;

    const res = await ordersService.markPaymentFailed("ord_w24_failed_legacy");
    expect(res.success).toBe(true);
  });

  it("markPaymentFailed: a doc with no identity fields fails the shape check", async () => {
    const doc: Record<string, any> = failedServerDoc();
    delete doc.customerId;
    delete doc.userId;
    fixture.serverDoc = doc;

    const res = await ordersService.markPaymentFailed("ord_w24_failed_noowner");
    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error.code).toBe("SERVER_DOC_SHAPE_INVALID");
  });
});
