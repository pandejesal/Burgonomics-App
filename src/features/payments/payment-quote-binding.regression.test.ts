/** @vitest-environment jsdom */
/**
 * Regression — quote binding / amount source in PaymentRepository:
 *  1. The ready quote that priced the cart is the single quote source: a stale
 *     caller-supplied quote id must not be bound to an amount priced from the
 *     ready quote, and a resumed attempt's amount/snapshot must use the live
 *     quote fees (`resumeDisplayTotals`), not the order's stored fare.
 *  2. A non-resume re-quote after a reload (fresh repository, same durable
 *     document id) must derive a NEW idempotency key — the key is derived from
 *     the fingerprint, which now carries the delivery quote id.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Store } from "@/features/stores/models/Store";

const mocks = vi.hoisted(() => ({
  createOnlineDraft: vi.fn(),
  markPaymentFailed: vi.fn(),
  createOrder: vi.fn(),
  calculateTotals: vi.fn(),
  prepareCheckout: vi.fn(),
}));

vi.mock("@/features/orders/repositories/OrderRepository", () => ({
  orderRepository: {
    createOnlineDraft: mocks.createOnlineDraft,
    markPaymentFailed: mocks.markPaymentFailed,
  },
}));
vi.mock("@/features/payments/services/paymentsService", () => ({
  paymentsService: { createOrder: mocks.createOrder },
}));
vi.mock("@/features/cart/repositories/CartRepository", () => ({
  cartRepository: {
    calculateTotals: mocks.calculateTotals,
    prepareCheckout: mocks.prepareCheckout,
  },
}));

import { PaymentRepository } from "@/features/payments/repositories/PaymentRepository";
import { useCartStore } from "@/features/cart/state/cartStore";
import { useStoreSelection } from "@/features/stores/state/storeStore";
import { useAuthStore } from "@/features/auth/state/authStore";
import { usePaymentStore } from "@/features/payments/state/paymentStore";
import { useCheckoutStore } from "@/features/checkout/state/checkoutStore";

const STORE = {
  id: "demo",
  name: "Burgonomics DEMO",
  lat: 23.0225,
  lng: 72.5714,
  isOpen: true,
  pricing: { minOrderAmount: 0 },
} as unknown as Store;

const gatewayOrder = (amount: number) => ({
  orderId: "order_rzp_quote",
  razorpayOrderId: "order_rzp_quote",
  amount,
  currency: "INR" as const,
  receipt: "rcpt_quote",
  keyId: "rzp_test_quote",
});

function readyFees(deliveryQuoteId: string, deliveryFee: number) {
  return {
    status: "ready" as const,
    orderType: "delivery" as const,
    packagingFee: 15,
    deliveryFee,
    deliveryQuoteId,
    provider: "borzo",
    expiresAt: Date.now() + 60_000,
    // The store this quote was priced for; production quotes always carry it.
    storeId: "demo",
  };
}

const resumeOrder = {
  id: "ord_resume_1",
  fulfillment: "delivery",
  branchId: "branch_1",
  store: {
    id: "demo",
    name: "Burgonomics DEMO",
    address: "1 Test Road",
    area: "A",
    city: "Surat",
    phone: "",
    lat: 23.0225,
    lng: 72.5714,
  },
  items: [
    {
      lineId: "l1",
      productId: "p1",
      storeId: "demo",
      name: "Burger",
      unitPrice: 300,
      quantity: 1,
      modifiers: [],
      availability: "available",
    },
  ],
  totals: {
    subtotal: 300,
    itemDiscount: 0,
    promoDiscount: 0,
    taxes: 14.29,
    cgst: 7.15,
    sgst: 7.14,
    gstRate: 0.05,
    deliveryFee: 57,
    packingFee: 15,
    grandTotal: 372,
    currency: "INR",
  },
  deliveryAddress: {
    label: "home",
    contactName: "Test",
    contactPhone: "+919106515036",
    line1: "1 Test Street",
    city: "Surat",
    state: "",
    pincode: "395007",
    lat: 23.03,
    lng: 72.58,
  },
  promo: null,
  tipAmount: 0,
  placedAt: new Date().toISOString(),
} as never;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.calculateTotals.mockResolvedValue({
    success: true,
    data: {
      subtotal: 300,
      taxes: 14.29,
      packingFee: 15,
      deliveryFee: 57,
      promoDiscount: 0,
      loyaltyDiscount: 0,
      grandTotal: 372,
    },
  });
  mocks.prepareCheckout.mockResolvedValue({
    success: true,
    data: { checkoutToken: "chk_token_quote" },
  });
  mocks.createOnlineDraft.mockResolvedValue({ success: true, data: { id: "ord_quote_1" } });
  mocks.markPaymentFailed.mockResolvedValue({ success: true, data: null });
  mocks.createOrder.mockResolvedValue({ success: true, data: gatewayOrder(372) });

  useCartStore.setState({
    lines: [
      {
        lineId: "l1",
        productId: "p1",
        name: "Burger",
        storeId: STORE.id,
        quantity: 1,
        unitPrice: 300,
        price: 300,
        availability: "available",
        modifiers: [],
      },
    ],
    storeId: STORE.id,
    status: "ready",
  });
  useStoreSelection.setState({ activeStore: STORE, fulfillment: "delivery" });
  useAuthStore.setState({
    status: "authenticated",
    user: { id: "usr_quote", phone: "+919106515036", name: "Test" },
    accessToken: "access",
    refreshToken: "refresh",
  });
  useCheckoutStore.setState({
    tipAmount: 0,
    loyaltyPointsToRedeem: 0,
    checkoutFees: readyFees("q_del_1", 57),
    feesRequestSeq: 1,
    feesKey: "demo||delivery|23|72.5",
  });
  usePaymentStore.getState().reset();
});

describe("quote binding / amount source regression", () => {
  it("binds the ready quote and live-fee amount on a re-quoted resume, not the stale caller quote or stored fare", async () => {
    useCheckoutStore.setState({ checkoutFees: readyFees("q_del_2", 63) });
    const repo = new PaymentRepository();

    const res = await repo.createPaymentOrder({
      resumeOrderId: "ord_resume_1",
      resumeOrder,
      deliveryQuoteId: "q_stale",
    });

    expect(res.success).toBe(true);
    const sent = mocks.createOrder.mock.calls[0][0] as {
      amount: number;
      deliveryQuoteId?: string;
      checkoutSnapshot: { totals: { grandTotal: number; deliveryFee: number } };
    };
    // Ready quote wins over the stale caller argument.
    expect(sent.deliveryQuoteId).toBe("q_del_2");
    // 300 + 15 packing + 63 live delivery fee (stored fare was 372 at fee 57).
    expect(sent.amount).toBe(378);
    expect(sent.checkoutSnapshot.totals).toMatchObject({ grandTotal: 378, deliveryFee: 63 });
  });

  it("ignores a ready quote minted for a DIFFERENT store on resume", async () => {
    // The customer browsed store B, then returned to an unpaid order at store A.
    // The global fees state still holds B's quote; it must not bind its quote id
    // to A's payment nor re-price A's bill with B's courier fare.
    useCheckoutStore.setState({
      checkoutFees: { ...readyFees("q_other_store", 99), storeId: "another_store" },
    });
    const repo = new PaymentRepository();

    const res = await repo.createPaymentOrder({
      resumeOrderId: "ord_resume_1",
      resumeOrder,
      // The caller captured the same foreign quote; it is not a valid fallback.
      deliveryQuoteId: "q_other_store",
    });

    expect(res.success).toBe(true);
    const sent = mocks.createOrder.mock.calls[0][0] as {
      deliveryQuoteId?: string;
      amount: number;
      checkoutSnapshot: { totals: { grandTotal: number; deliveryFee: number } };
    };
    expect(sent.deliveryQuoteId).toBeUndefined();
    // The document's own bill (₹372 at ₹57 delivery), never B's ₹99 fee.
    expect(sent.amount).toBe(372);
    expect(sent.checkoutSnapshot.totals).toMatchObject({ grandTotal: 372, deliveryFee: 57 });
  });

  it("omits an expired ready delivery quote instead of binding it to the create", async () => {
    // F4 regression: a `status: "ready"` quote that has expired was still used
    // as the deliveryQuoteId here, while cartBillView already treated it as
    // hidden. Same predicate now, so the stale id is never sent.
    useCheckoutStore.setState({
      checkoutFees: { ...readyFees("q_expired", 57), expiresAt: Date.now() - 1_000 },
    });
    const repo = new PaymentRepository();

    const res = await repo.createPaymentOrder({ deliveryQuoteId: "q_expired" });

    expect(res.success).toBe(true);
    const sent = mocks.createOrder.mock.calls[0][0] as { deliveryQuoteId?: string };
    expect(sent.deliveryQuoteId).toBeUndefined();
  });

  it("derives a NEW idempotency key after a re-quote on a fresh repository reusing the same document id", async () => {
    const firstRepo = new PaymentRepository();
    const first = await firstRepo.createPaymentOrder();
    expect(first.success).toBe(true);
    const firstKey = (mocks.createOrder.mock.calls[0][0] as { idempotencyKey: string })
      .idempotencyKey;
    expect(mocks.createOrder.mock.calls[0][0]).toMatchObject({ orderId: "ord_quote_1" });

    // Reload-equivalent: fresh repository (no recorded checkout), same durable
    // document id in the payment store, but the delivery was re-quoted.
    useCheckoutStore.setState({ checkoutFees: readyFees("q_del_2", 63) });
    usePaymentStore.getState().setInternalOrderId("ord_quote_1");
    const reloadedRepo = new PaymentRepository();
    const retry = await reloadedRepo.createPaymentOrder();

    expect(retry.success).toBe(true);
    const sent = mocks.createOrder.mock.calls[1][0] as {
      orderId: string;
      deliveryQuoteId?: string;
      idempotencyKey: string;
    };
    expect(sent.deliveryQuoteId).toBe("q_del_2");
    // Same document id, new quote: the old key would resolve to the old intent.
    expect(sent.idempotencyKey).not.toBe(firstKey);
  });

  it("charges a resumed EXCLUSIVE order its stored GST-inclusive total, adding only a fee delta on re-quote", async () => {
    // ₹100 food + ₹15 packaging, GST added at checkout: 100 + 15 + 5.00 + 0.75.
    const exclusiveOrder = {
      ...(resumeOrder as unknown as Record<string, unknown>),
      id: "ord_resume_exclusive",
      fulfillment: "takeaway",
      totals: {
        subtotal: 100,
        itemDiscount: 0,
        promoDiscount: 0,
        taxes: 5.75,
        foodGst: 5,
        packagingGst: 0.75,
        taxModel: "exclusive",
        cgst: 2.88,
        sgst: 2.87,
        gstRate: 0.05,
        deliveryFee: 0,
        packingFee: 15,
        grandTotal: 120.75,
        currency: "INR",
      },
    } as never;
    const takeawayFees = (packagingFee: number) => ({
      status: "ready" as const,
      orderType: "takeaway" as const,
      packagingFee,
      deliveryFee: 0,
      deliveryQuoteId: null,
      provider: null,
      expiresAt: null,
      storeId: "demo",
    });

    useCheckoutStore.setState({ checkoutFees: takeawayFees(15) });
    const repo = new PaymentRepository();
    const first = await repo.createPaymentOrder({
      resumeOrderId: "ord_resume_exclusive",
      resumeOrder: exclusiveOrder,
    });
    expect(first.success).toBe(true);
    const sent = mocks.createOrder.mock.calls[0][0] as {
      amount: number;
      checkoutSnapshot: { totals: Record<string, unknown> };
    };
    // The dropped GST was the finding: the charge must be the stored ₹120.75.
    expect(sent.amount).toBe(120.75);
    expect(sent.checkoutSnapshot.totals).toMatchObject({
      grandTotal: 120.75,
      taxModel: "exclusive",
      foodGst: 5,
      packagingGst: 0.75,
      packingFee: 15,
    });

    // A re-quoted ₹20 packaging fee moves the total by the fee AND its GST:
    // 120.75 + 5.00 + 0.25 = 126.00.
    useCheckoutStore.setState({ checkoutFees: takeawayFees(20) });
    const second = await repo.createPaymentOrder({
      resumeOrderId: "ord_resume_exclusive",
      resumeOrder: exclusiveOrder,
    });
    expect(second.success).toBe(true);
    const resent = mocks.createOrder.mock.calls[1][0] as {
      amount: number;
      checkoutSnapshot: { totals: Record<string, unknown> };
    };
    expect(resent.amount).toBe(126);
    expect(resent.checkoutSnapshot.totals).toMatchObject({
      grandTotal: 126,
      taxes: 6,
      packagingGst: 1,
    });
  });
});
