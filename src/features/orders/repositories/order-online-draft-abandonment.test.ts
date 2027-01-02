/** @vitest-environment jsdom */
/**
 * F1 client retirement/discard rules for pendingOnlineDraft.
 *
 * Pins:
 *  - server-confirmed retirement clears local pendingOnlineDraft and lets a
 *    changed checkout start a fresh attempt (including after payment failure);
 *  - `ORDER_DRAFT_INVALID` / `DRAFT_NOT_OPEN` refusals clear local draft ONLY
 *    after fresh server truth proves the order is not paying (proven uncaptured,
 *    proven absent, or already settled/paid — never an in-flight payment);
 *  - NEVER clears local draft on `DRAFT_PAYMENT_IN_PROGRESS`, unconfirmed
 *    transport failures, or when fresh server order state is ambiguous/unreadable.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fail, ok } from "@/core/network/http";

const h = vi.hoisted(() => ({
  calculateTotals: vi.fn(),
  createDraft: vi.fn(),
  retireDraft: vi.fn(),
  refreshOrderStrict: vi.fn(),
}));

vi.mock("@/features/cart/repositories/CartRepository", () => ({
  cartRepository: { calculateTotals: h.calculateTotals },
}));
vi.mock("@/features/payments/services/onlineDraftService", () => ({
  createOnlineDraftOnServer: h.createDraft,
  retireOnlineDraftOnServer: h.retireDraft,
}));
const cartState = { lines: [{ productId: "p1", quantity: 1 }], promo: null };
vi.mock("@/features/cart/state/cartStore", () => ({
  useCartStore: { getState: () => cartState },
}));
vi.mock("@/features/stores/state/storeStore", () => ({
  useStoreSelection: {
    getState: () => ({
      activeStore: { id: "store-A", name: "Outlet", pricing: {} },
      fulfillment: "takeaway",
    }),
  },
}));
vi.mock("@/features/addresses", () => ({
  useAddressStore: { getState: () => ({}) },
  selectSelectedAddress: () => undefined,
}));
vi.mock("@/features/checkout/state/checkoutStore", () => ({
  useCheckoutStore: {
    getState: () => ({
      orderNotes: "",
      pickupInstructions: "",
      deliveryInstructions: "",
      diningNotes: "",
      tipAmount: 0,
      tableNumber: "",
      whatsappOptIn: false,
      checkoutFees: { status: "idle" },
    }),
  },
}));
vi.mock("@/features/orders/services/ordersService", () => ({
  ordersService: { refreshOrderStrict: h.refreshOrderStrict },
}));

import { configureAuthUidSource } from "@/features/auth/utils/scopedPersistence";
import { OrderRepository } from "./OrderRepository";
import { readPendingOnlineDraft } from "@/features/payments/services/pendingOnlineDraft";

let uid = "cust_abandon_local";
configureAuthUidSource({ getUid: () => uid, subscribe: () => () => undefined });

const UNPAID_CANCELLED_ORDER = {
  id: "ord_server_prior",
  paymentStatus: "failed",
  payment: { method: "online", status: "failed" },
  status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
};

beforeEach(() => {
  localStorage.clear();
  uid = "cust_abandon_local";
  cartState.lines = [{ productId: "p1", quantity: 1 }];
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: { request: async (_key: string, callback: () => unknown) => callback() },
  });
  h.calculateTotals
    .mockReset()
    .mockResolvedValue({ success: true, data: { subtotal: 100, grandTotal: 100 } });
  h.retireDraft.mockReset().mockResolvedValue(ok(undefined));
  h.refreshOrderStrict.mockReset().mockResolvedValue(ok(UNPAID_CANCELLED_ORDER));
  h.createDraft
    .mockReset()
    .mockImplementation(async (request: { orderId: string; attemptId: string }) => ({
      success: true,
      data: {
        orderId: request.orderId,
        id: request.orderId,
        attemptId: request.attemptId,
        replayed: false,
        amountPaise: 10000,
        totals: {},
        status: { code: "PLACED", label: "Placed", kind: "upcoming", terminal: false },
      },
    }));
});

describe("OrderRepository failed/stale draft abandonment (F1)", () => {
  it("retires a failed prior draft on changed checkout and replaces local pendingOnlineDraft with a fresh attempt", async () => {
    const repo = new OrderRepository();
    expect((await repo.createOnlineDraft()).success).toBe(true);
    const original = readPendingOnlineDraft()!;
    // Server confirmed retirement (now allowed for paymentStatus=failed drafts).
    cartState.lines = [{ productId: "p1", quantity: 2 }];
    const next = await repo.createOnlineDraft();

    expect(next.success).toBe(true);
    expect(h.retireDraft).toHaveBeenCalledTimes(1);
    expect(h.retireDraft).toHaveBeenCalledWith(original.orderId, original.attemptId);
    const current = readPendingOnlineDraft()!;
    expect(current.orderId).not.toBe(original.orderId);
    expect(current.attemptId).not.toBe(original.attemptId);
    expect(current.request.items).toEqual([{ productId: "p1", quantity: 2 }]);
  });

  it("never sends local-only notesDigest or unknown keys to createOnlineDraftOnServer", async () => {
    const ALLOWED_KEYS = new Set([
      "orderId",
      "attemptId",
      "storeId",
      "branchId",
      "orderType",
      "items",
      "deliveryQuoteId",
      "addressId",
      "couponCode",
      "tipAmount",
      "notes",
      "fulfillmentInstructions",
      "tableNumber",
      "whatsappOptIn",
    ]);
    const repo = new OrderRepository();
    expect((await repo.createOnlineDraft()).success).toBe(true);
    const wireBody = h.createDraft.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(wireBody).toBeTruthy();
    expect("notesDigest" in wireBody).toBe(false);
    expect(Object.keys(wireBody).filter((key) => !ALLOWED_KEYS.has(key))).toEqual([]);
  });

  it("NEVER clears local draft or proceeds to a new draft on DRAFT_PAYMENT_IN_PROGRESS", async () => {
    const repo = new OrderRepository();
    expect((await repo.createOnlineDraft()).success).toBe(true);
    const original = readPendingOnlineDraft()!;
    h.retireDraft.mockResolvedValueOnce(
      fail(
        "DRAFT_PAYMENT_IN_PROGRESS",
        "Finish your previous online payment before changing checkout.",
      ),
    );
    cartState.lines = [{ productId: "p1", quantity: 3 }];
    const res = await repo.createOnlineDraft();

    expect(res.success).toBe(false);
    if (!res.success) expect(res.error.code).toBe("DRAFT_PAYMENT_IN_PROGRESS");
    expect(readPendingOnlineDraft()?.orderId).toBe(original.orderId);
    expect(readPendingOnlineDraft()?.attemptId).toBe(original.attemptId);
    expect(h.refreshOrderStrict).not.toHaveBeenCalled();
    expect(h.createDraft).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["sweep-cancelled failed order", { ...UNPAID_CANCELLED_ORDER }],
    [
      "PLACED failed payment",
      { ...UNPAID_CANCELLED_ORDER, status: { code: "PLACED", kind: "upcoming", terminal: false } },
    ],
    [
      "pending payment with no money markers and cancelled terminal status",
      {
        id: "ord_swept_pending",
        paymentStatus: "pending",
        payment: { method: "online", status: "pending" },
        status: { code: "CANCELLED", kind: "cancelled", terminal: true },
      },
    ],
  ])(
    "clears local draft and proceeds when retire returns ORDER_DRAFT_INVALID and server order is proven unpaid (%s)",
    async (_label, serverOrder) => {
      const repo = new OrderRepository();
      expect((await repo.createOnlineDraft()).success).toBe(true);
      const original = readPendingOnlineDraft()!;
      h.retireDraft.mockResolvedValueOnce(fail("ORDER_DRAFT_INVALID", "Order no longer open"));
      h.refreshOrderStrict.mockResolvedValueOnce(ok(serverOrder));
      cartState.lines = [{ productId: "p1", quantity: 2 }];

      const res = await repo.createOnlineDraft();
      expect(res.success).toBe(true);
      expect(h.refreshOrderStrict).toHaveBeenCalledWith(original.orderId);
      expect(readPendingOnlineDraft()?.orderId).not.toBe(original.orderId);
    },
  );

  it("clears local draft when retire returns DRAFT_NOT_OPEN and fresh server read proves order absent", async () => {
    const repo = new OrderRepository();
    expect((await repo.createOnlineDraft()).success).toBe(true);
    const original = readPendingOnlineDraft()!;
    h.retireDraft.mockResolvedValueOnce(fail("DRAFT_NOT_OPEN", "Draft not open"));
    h.refreshOrderStrict.mockResolvedValueOnce(ok(null));
    cartState.lines = [{ productId: "p1", quantity: 2 }];

    const res = await repo.createOnlineDraft();
    expect(res.success).toBe(true);
    expect(readPendingOnlineDraft()?.orderId).not.toBe(original.orderId);
  });

  it("clears a stale local draft pointing at an already PAID order (settled, no payment in flight)", async () => {
    const repo = new OrderRepository();
    expect((await repo.createOnlineDraft()).success).toBe(true);
    const original = readPendingOnlineDraft()!;
    h.retireDraft.mockResolvedValueOnce(fail("ORDER_DRAFT_INVALID", "Already paid"));
    h.refreshOrderStrict.mockResolvedValueOnce(
      ok({
        id: original.orderId,
        paymentStatus: "completed",
        paymentChannel: "razorpay",
        payment: {
          method: "online",
          status: "completed",
          razorpayPaymentId: "pay_done",
          capturedAmountPaise: 12075,
        },
        status: { code: "CONFIRMED", label: "Confirmed", kind: "in_progress", terminal: false },
      } as never),
    );
    cartState.lines = [{ productId: "p1", quantity: 2 }];

    const res = await repo.createOnlineDraft();
    expect(res.success).toBe(true);
    expect(readPendingOnlineDraft()?.orderId).not.toBe(original.orderId);
  });

  it.each([
    [
      "live verify-in-flight marker on pending order",
      {
        id: "ord_live_verify",
        paymentStatus: "pending",
        payment: { method: "online", status: "pending" },
        paymentAttempt: { status: "verifying", startedAt: Date.now() },
        status: { code: "PLACED", kind: "upcoming", terminal: false },
      },
      "order",
    ],
    [
      "pending order with recorded razorpayPaymentId (ambiguous)",
      {
        id: "ord_ambig_payid",
        paymentStatus: "pending",
        payment: { method: "online", status: "pending", razorpayPaymentId: "pay_may" },
        status: { code: "PLACED", kind: "upcoming", terminal: false },
      },
      "order",
    ],
    [
      "paymentStatus awaiting_capture",
      {
        id: "ord_awcap",
        paymentStatus: "awaiting_capture",
        payment: { method: "online", status: "awaiting_capture" },
        status: { code: "PLACED", kind: "upcoming", terminal: false },
      },
      "order",
    ],
    ["fresh server read fails (unproven)", null, "fail"],
  ])(
    "keeps local draft when retire refuses ORDER_DRAFT_INVALID but order state is NOT proven non-paying (%s)",
    async (_label, serverOrder, mode) => {
      const repo = new OrderRepository();
      expect((await repo.createOnlineDraft()).success).toBe(true);
      const original = readPendingOnlineDraft()!;
      h.retireDraft.mockResolvedValueOnce(fail("ORDER_DRAFT_INVALID", "Not open"));
      h.refreshOrderStrict.mockResolvedValueOnce(
        mode === "fail"
          ? fail("ORDER_READ_FAILED", "Network offline", true)
          : ok(serverOrder as never),
      );
      cartState.lines = [{ productId: "p1", quantity: 2 }];

      const res = await repo.createOnlineDraft();
      expect(res.success).toBe(false);
      if (!res.success) expect(res.error.code).toBe("ORDER_DRAFT_INVALID");
      expect(readPendingOnlineDraft()?.orderId).toBe(original.orderId);
      expect(h.createDraft).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps local draft on DRAFT_RETIRE_UNCONFIRMED (network/transport failure, retirement not confirmed)", async () => {
    const repo = new OrderRepository();
    expect((await repo.createOnlineDraft()).success).toBe(true);
    const original = readPendingOnlineDraft()!;
    h.retireDraft.mockResolvedValueOnce(
      fail("DRAFT_RETIRE_UNCONFIRMED", "Couldn't resolve previous checkout", true),
    );
    cartState.lines = [{ productId: "p1", quantity: 2 }];

    const res = await repo.createOnlineDraft();
    expect(res.success).toBe(false);
    if (!res.success) expect(res.error.code).toBe("DRAFT_RETIRE_UNCONFIRMED");
    expect(readPendingOnlineDraft()?.orderId).toBe(original.orderId);
  });

  it("same-basket submitOnlineDraft DRAFT_NOT_OPEN clears local draft only when server proves uncaptured", async () => {
    const repo = new OrderRepository();
    expect((await repo.createOnlineDraft()).success).toBe(true);
    const original = readPendingOnlineDraft()!;
    // Next same-basket submit: server refuses with DRAFT_NOT_OPEN (e.g. closed draft).
    h.createDraft.mockResolvedValueOnce(fail("DRAFT_NOT_OPEN", "Draft is closed"));
    h.refreshOrderStrict.mockResolvedValueOnce(ok(UNPAID_CANCELLED_ORDER));

    const blocked = await repo.createOnlineDraft();
    expect(blocked.success).toBe(false);
    if (!blocked.success) expect(blocked.error.code).toBe("DRAFT_NOT_OPEN");
    expect(h.retireDraft).not.toHaveBeenCalled();
    expect(readPendingOnlineDraft()).toBeNull();

    // Fresh call mints a brand-new attempt instead of replaying dead one.
    expect((await repo.createOnlineDraft()).success).toBe(true);
    expect(readPendingOnlineDraft()?.orderId).not.toBe(original.orderId);
  });

  it("same-basket submitOnlineDraft ORDER_DRAFT_INVALID NEVER clears when fresh order has live verifying payment", async () => {
    const repo = new OrderRepository();
    expect((await repo.createOnlineDraft()).success).toBe(true);
    const original = readPendingOnlineDraft()!;
    h.createDraft.mockResolvedValueOnce(fail("ORDER_DRAFT_INVALID", "Invalid draft"));
    h.refreshOrderStrict.mockResolvedValueOnce(
      ok({
        ...UNPAID_CANCELLED_ORDER,
        paymentStatus: "pending",
        payment: { method: "online", status: "pending" },
        paymentAttempt: { status: "verifying", startedAt: Date.now() },
        status: { code: "PLACED", kind: "upcoming", terminal: false },
      }),
    );

    const res = await repo.createOnlineDraft();
    expect(res.success).toBe(false);
    expect(readPendingOnlineDraft()?.orderId).toBe(original.orderId);
  });

  it("same-basket submitOnlineDraft DRAFT_PAYMENT_IN_PROGRESS NEVER clears local draft", async () => {
    const repo = new OrderRepository();
    expect((await repo.createOnlineDraft()).success).toBe(true);
    const original = readPendingOnlineDraft()!;
    h.createDraft.mockResolvedValueOnce(
      fail(
        "DRAFT_PAYMENT_IN_PROGRESS",
        "Finish your previous online payment before changing checkout.",
      ),
    );

    const res = await repo.createOnlineDraft();
    expect(res.success).toBe(false);
    if (!res.success) expect(res.error.code).toBe("DRAFT_PAYMENT_IN_PROGRESS");
    expect(readPendingOnlineDraft()?.orderId).toBe(original.orderId);
  });
});
