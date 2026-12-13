/**
 * CUS-16 — paying an abandoned order must bind the gateway to that SAME
 * `orders/{id}`, not mint a second order (firestore.rules allow create only,
 * so a rewrite is denied and a second doc would duplicate the customer's
 * history). The next live test pays ord_1793523404362_PKKeDF from tracking.
 *
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  createOnlineDraft: vi.fn(),
  createOrder: vi.fn(),
  setInternalOrderId: vi.fn(),
  checkoutFees: { status: "idle" } as Record<string, unknown>,
  // Each outlet resolves its own configured branch. store_a's config agrees
  // with the branch written on the order; "demo" is the configured default.
  resolveBranchId: vi.fn(async (storeId: string) => (storeId === "store_a" ? "branch_A" : "demo")),
}));

vi.mock("@/features/cart/repositories/CartRepository", () => ({
  cartRepository: {
    calculateTotals: vi.fn(async () => ({
      success: true,
      data: {
        subtotal: 10,
        taxes: 0.48,
        packingFee: 0,
        deliveryFee: 0,
        promoDiscount: 0,
        grandTotal: 10,
      },
    })),
    prepareCheckout: vi.fn(async () => ({ success: true, data: { checkoutToken: "ct" } })),
  },
}));

vi.mock("@/features/cart/state/cartStore", () => ({
  useCartStore: {
    getState: () => ({
      lines: [
        {
          lineId: "l1",
          productId: "prod_demo_30653",
          storeId: "demo",
          name: "Matar Mushroom Rice Bowl",
          unitPrice: 10,
          quantity: 1,
          modifiers: [],
        },
      ],
      promo: null,
    }),
  },
}));

vi.mock("@/features/stores/state/storeStore", () => ({
  useStoreSelection: {
    getState: () => ({
      activeStore: {
        id: "demo",
        name: "DEMO",
        supports: { delivery: true, takeaway: true, dineIn: false },
      },
      fulfillment: "takeaway",
    }),
  },
}));

// The branch link now resolves from checkout-config, not the store document.
vi.mock("@/features/stores/services/outletConfigService", () => ({
  STORE_NOT_LINKED_CODE: "STORE_NOT_LINKED",
  outletConfigService: {
    resolveBranchId: fixture.resolveBranchId,
    getCheckoutConfig: vi.fn(async () => ({
      success: true,
      data: { branchId: "demo", acceptsOnline: true },
    })),
    getMenuScope: vi.fn(async () => ({
      success: false,
      error: { code: "STORE_NOT_LINKED", message: "not linked", retryable: false },
    })),
    clearCache: vi.fn(),
  },
}));

vi.mock("@/features/stores/utils/serviceArea", () => ({
  DEFAULT_DELIVERY_RADIUS_KM: 5,
  getDeliveryDistanceKm: () => 0,
  isStoreInDeliveryArea: () => true,
}));

vi.mock("@/features/auth/state/authStore", () => ({
  useAuthStore: {
    getState: () => ({
      user: { id: "uid_qa", name: "QA", phone: "+919876543210" },
      isBootstrapped: true,
    }),
  },
  selectIsAuthenticated: () => true,
}));

vi.mock("@/features/addresses", () => ({
  useAddressStore: { getState: () => ({ selectedId: null }) },
  selectSelectedAddress: () => null,
}));

vi.mock("@/features/checkout/state/checkoutStore", () => ({
  useCheckoutStore: {
    getState: () => ({
      orderNotes: "",
      deliveryInstructions: "",
      pickupInstructions: "",
      diningNotes: "",
      tipAmount: 0,
      checkoutFees: fixture.checkoutFees,
    }),
  },
}));

vi.mock("@/features/orders/repositories/OrderRepository", () => ({
  orderRepository: { createOnlineDraft: fixture.createOnlineDraft },
}));

vi.mock("@/features/payments/state/paymentStore", () => ({
  usePaymentStore: {
    getState: () => ({
      internalOrderId: null,
      setInternalOrderId: fixture.setInternalOrderId,
      setGatewayOrderId: vi.fn(),
      reconciliationPending: false,
    }),
  },
  loadPaymentReconciliation: () => null,
  releaseStalePaidBasketGuard: vi.fn(),
  computeBasketHash: () => "basket_hash_stub",
  isBasketEmpty: () => true,
}));

import { PaymentRepository } from "@/features/payments/repositories/PaymentRepository";

/** An unpaid order document priced for `storeId` with a server-written branch. */
function makeResumeOrder(storeId: string, branchId: string) {
  return {
    id: `ord_${storeId}`,
    shortCode: "BG-A",
    status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
    fulfillment: "takeaway",
    branchId,
    store: {
      id: storeId,
      name: "Store A",
      address: "1 A Road",
      area: "A",
      city: "Surat",
      phone: "",
      lat: 21.1,
      lng: 72.7,
    },
    items: [
      {
        lineId: "l1",
        productId: "prod_demo_30653",
        storeId,
        name: "Matar Mushroom Rice Bowl",
        unitPrice: 10,
        quantity: 1,
        modifiers: [],
        availability: "available",
      },
    ],
    totals: {
      subtotal: 10,
      itemDiscount: 0,
      promoDiscount: 0,
      taxes: 0.48,
      cgst: 0.24,
      sgst: 0.24,
      gstRate: 0.05,
      deliveryFee: 0,
      packingFee: 0,
      grandTotal: 10,
      currency: "INR",
    },
    payment: { method: "online", label: "Pay Online", status: "pending" },
    placedAt: new Date().toISOString(),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  fixture.checkoutFees = { status: "idle" };
  fixture.createOrder.mockResolvedValue({
    success: true,
    data: {
      orderId: "order_rzp_resume",
      razorpayOrderId: "order_rzp_resume",
      amount: 10,
      currency: "INR",
      receipt: "rcpt_resume",
      keyId: "rzp_test_key",
    },
  });
});

describe("resuming an unpaid order", () => {
  it("binds the gateway order to the existing id and creates no second order", async () => {
    const repository = new PaymentRepository({ createOrder: fixture.createOrder } as never);

    const res = await repository.createPaymentOrder({
      resumeOrderId: "ord_1793523404362_PKKeDF",
    });

    expect(res.success).toBe(true);
    expect(fixture.createOnlineDraft).not.toHaveBeenCalled();
    expect(fixture.createOrder).toHaveBeenCalledTimes(1);
    expect(fixture.createOrder.mock.calls[0][0]).toMatchObject({
      orderId: "ord_1793523404362_PKKeDF",
      branchId: "demo",
    });
    expect(fixture.setInternalOrderId).toHaveBeenCalledWith("ord_1793523404362_PKKeDF");
  });

  it("still creates the pending order when no resume id is given", async () => {
    fixture.createOnlineDraft.mockResolvedValue({
      success: true,
      data: { id: "ord_new" },
    });
    const repository = new PaymentRepository({ createOrder: fixture.createOrder } as never);

    await repository.createPaymentOrder({});

    expect(fixture.createOnlineDraft).toHaveBeenCalledTimes(1);
    expect(fixture.createOnlineDraft.mock.calls[0][0]).toMatchObject({ branchId: "demo" });
    expect(fixture.createOrder.mock.calls[0][0]).toMatchObject({ orderId: "ord_new" });
  });

  it("never shares an idempotency key between two different resumed orders", async () => {
    // The server binds a payment intent to ONE order and refuses a live intent
    // minted for another, so the key must be scoped to the resumed order — two
    // abandoned orders can carry the identical basket.
    const repository = new PaymentRepository({ createOrder: fixture.createOrder } as never);

    await repository.createPaymentOrder({ resumeOrderId: "ord_1793523404362_PKKeDF" });
    await repository.createPaymentOrder({ resumeOrderId: "ord_1793525626991_ulZ3RS" });

    expect(fixture.createOrder).toHaveBeenCalledTimes(2);
    const firstKey = (fixture.createOrder.mock.calls[0][0] as { idempotencyKey: string })
      .idempotencyKey;
    const secondKey = (fixture.createOrder.mock.calls[1][0] as { idempotencyKey: string })
      .idempotencyKey;
    expect(firstKey).not.toBe(secondKey);
  });

  it("never pairs the active store with a resumed order's branch from a different store", async () => {
    // Active store in the store store is "demo"; the resumed order belongs
    // to store_a with branch_A. The gateway request must never carry the
    // mismatched pair (demo + branch_A): the resume path drives storeId
    // from the order, so the pair stays consistent (store_a + branch_A).
    const repository = new PaymentRepository({ createOrder: fixture.createOrder } as never);
    const resumeOrder = makeResumeOrder("store_a", "branch_A");

    const res = await repository.createPaymentOrder({
      resumeOrderId: "ord_store_a",
      resumeOrder: resumeOrder as never,
    });

    expect(res.success).toBe(true);
    const sent = fixture.createOrder.mock.calls[0][0] as Record<string, unknown>;
    expect(sent).not.toMatchObject({ storeId: "demo", branchId: "branch_A" });
    expect(sent).toMatchObject({ storeId: "store_a", branchId: "branch_A" });
    // The order's branch is NOT reused across stores: the fallback resolves
    // the branch for the order's store from checkout-config instead.
    expect(fixture.resolveBranchId).toHaveBeenCalledWith("store_a");
  });

  it("reuses the order's branch when the resume store is the checkout store", async () => {
    // Checkout selection and the abandoned order both name "demo". The order's
    // server-written branch differs from checkout-config's "demo" answer, so
    // seeing it on the gateway proves the same-store guard still reuses it.
    fixture.createOnlineDraft.mockResolvedValue({
      success: true,
      data: { id: "ord_same_store" },
    });
    const repository = new PaymentRepository({ createOrder: fixture.createOrder } as never);

    const res = await repository.createPaymentOrder({
      resumeOrder: makeResumeOrder("demo", "branch_from_order") as never,
    });

    expect(res.success).toBe(true);
    expect(fixture.resolveBranchId).not.toHaveBeenCalled();
    // No resumeOrderId, so a fresh draft is bound. Draft and gateway must carry
    // the identical store/branch context for the same outlet.
    expect(fixture.createOnlineDraft).toHaveBeenCalledTimes(1);
    const draft = fixture.createOnlineDraft.mock.calls[0][0] as Record<string, unknown>;
    const sent = fixture.createOrder.mock.calls[0][0] as Record<string, unknown>;
    expect(draft).toMatchObject({ branchId: "branch_from_order" });
    expect(sent).toMatchObject({
      storeId: "demo",
      branchId: "branch_from_order",
      orderId: "ord_same_store",
    });
    expect(sent.branchId).toBe(draft.branchId);
  });

  it("binds draft and gateway to the ready quote's branchless context, not a late-resolved branch", async () => {
    // The ready quote was priced branchless for store "demo"; checkout-config
    // would now answer "demo" (the outlet mock). The attempt must carry
    // exactly the quote's branch (none) in BOTH the draft and the gateway.
    fixture.checkoutFees = {
      status: "ready",
      orderType: "takeaway",
      packagingFee: 0,
      deliveryFee: 0,
      deliveryQuoteId: null,
      provider: null,
      expiresAt: null,
      storeId: "demo",
      branchId: null,
    };
    fixture.createOnlineDraft.mockResolvedValue({
      success: true,
      data: { id: "ord_new" },
    });
    const repository = new PaymentRepository({ createOrder: fixture.createOrder } as never);

    await repository.createPaymentOrder({});

    expect(fixture.createOnlineDraft.mock.calls[0][0]).toMatchObject({ branchId: null });
    const sent = fixture.createOrder.mock.calls[0][0] as Record<string, unknown>;
    expect(sent.branchId).toBeUndefined();
  });

  it("binds draft and gateway to the ready quote's branch when the quote carries one", async () => {
    fixture.checkoutFees = {
      status: "ready",
      orderType: "takeaway",
      packagingFee: 0,
      deliveryFee: 0,
      deliveryQuoteId: null,
      provider: null,
      expiresAt: null,
      storeId: "demo",
      branchId: "branch_q",
    };
    fixture.createOnlineDraft.mockResolvedValue({
      success: true,
      data: { id: "ord_new" },
    });
    const repository = new PaymentRepository({ createOrder: fixture.createOrder } as never);

    await repository.createPaymentOrder({});

    expect(fixture.createOnlineDraft.mock.calls[0][0]).toMatchObject({ branchId: "branch_q" });
    expect(fixture.createOrder.mock.calls[0][0]).toMatchObject({ branchId: "branch_q" });
  });
});
