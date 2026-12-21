/** @vitest-environment jsdom */
/**
 * R8 × CUS-09 — the payment create is bound to the server's delivery quote.
 *
 *  - The amount sent is the displayed bill, which includes the quoted fee, so
 *    when the server agrees no price-change dialog appears and the customer is
 *    charged exactly what they saw.
 *  - The quote id travels with the create.
 *  - A 409 DELIVERY_QUOTE_EXPIRED retry re-quotes at the screen and re-sends
 *    the SAME internal order id — one order, one Razorpay order, no duplicate.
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
import { needsRepriceAcceptance } from "@/features/checkout/utils/repriceAcceptance";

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

beforeEach(() => {
  vi.clearAllMocks();
  // 300 food + 15 packaging + 57 courier quote.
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
    checkoutFees: {
      status: "ready",
      orderType: "delivery",
      packagingFee: 15,
      deliveryFee: 57,
      deliveryQuoteId: "q_del_1",
      provider: "borzo",
      storeId: STORE.id,
      expiresAt: Date.now() + 60_000,
    },
    feesRequestSeq: 1,
    feesKey: "demo||delivery|23|72.5",
  });
  usePaymentStore.getState().reset();
});

describe("R8 payment create is bound to the live delivery quote", () => {
  it("charges exactly the displayed bill and sends the quote id", async () => {
    const repo = new PaymentRepository();
    const res = await repo.createPaymentOrder();

    expect(res.success).toBe(true);
    const sent = mocks.createOrder.mock.calls[0][0];
    expect(sent.amount).toBe(372);
    expect(sent.deliveryQuoteId).toBe("q_del_1");

    // Server agreed: no dialog, and the amount the customer saw is the amount
    // that will be charged.
    expect(needsRepriceAcceptance(372, res.success ? res.data.amount : undefined, null)).toBe(
      false,
    );
  });

  it("asks the draft repository to replace the pending order before paying a renewed quote", async () => {
    mocks.createOrder.mockResolvedValueOnce({
      success: false,
      error: {
        code: "DELIVERY_QUOTE_EXPIRED",
        message: "Delivery quote expired.",
        retryable: true,
      },
    });
    const repo = new PaymentRepository();

    const first = await repo.createPaymentOrder({ deliveryQuoteId: "q_old" });
    expect(first.success).toBe(false);
    if (!first.success) expect(first.error.code).toBe("DELIVERY_QUOTE_EXPIRED");

    // A quote cannot be substituted in a payment request: pay only the new
    // draft, after the repository retires the positively unpayable original.
    useCheckoutStore.setState({
      checkoutFees: {
        status: "ready",
        orderType: "delivery",
        packagingFee: 15,
        deliveryFee: 63,
        deliveryQuoteId: "q_new",
        provider: "borzo",
        storeId: STORE.id,
        expiresAt: Date.now() + 60_000,
      },
    });
    mocks.createOnlineDraft.mockResolvedValueOnce({
      success: true,
      data: { id: "ord_quote_renewed" },
    });
    const retry = await repo.createPaymentOrder({ deliveryQuoteId: "q_new" });

    expect(retry.success).toBe(true);
    expect(mocks.createOnlineDraft).toHaveBeenCalledTimes(2);
    expect(mocks.createOnlineDraft).toHaveBeenLastCalledWith({
      orderId: undefined,
      deliveryQuoteId: "q_new",
      // The attempt's branch is bound once in PaymentRepository and passed
      // to the draft so draft and gateway can never carry different branches.
      branchId: null,
    });
    expect(mocks.createOrder).toHaveBeenCalledTimes(2);
    expect(mocks.createOrder.mock.calls[1][0].deliveryQuoteId).toBe("q_new");
    expect(mocks.createOrder.mock.calls[1][0].orderId).toBe("ord_quote_renewed");
    expect(mocks.createOrder.mock.calls[1][0].idempotencyKey).not.toBe(
      mocks.createOrder.mock.calls[0][0].idempotencyKey,
    );
  });

  it("binds a re-quoted fare to a NEW attempt: fresh key, fresh document, new gateway order", async () => {
    // D1 × server contract: `razorpay.service.ts` answers a KNOWN idempotency
    // key from its stored intent BEFORE it validates the new delivery quote, so
    // re-sending the old key after a re-quote returns the OLD gateway order and
    // OLD amount. A changed quote therefore needs a genuinely new attempt — a
    // new key and a new pending document (the previous doc still describes the
    // previous fare and `firestore.rules` allow create only). The old document
    // and gateway order are left untouched for the server to expire.
    const repo = new PaymentRepository();
    const first = await repo.createPaymentOrder();
    expect(first.success).toBe(true);
    expect(mocks.createOrder.mock.calls[0][0]).toMatchObject({
      orderId: "ord_quote_1",
      deliveryQuoteId: "q_del_1",
    });
    const firstKey = (mocks.createOrder.mock.calls[0][0] as { idempotencyKey: string })
      .idempotencyKey;

    useCheckoutStore.setState({
      checkoutFees: {
        status: "ready",
        orderType: "delivery",
        packagingFee: 15,
        deliveryFee: 63,
        deliveryQuoteId: "q_del_2",
        provider: "borzo",
        storeId: STORE.id,
        expiresAt: Date.now() + 60_000,
      },
    });
    mocks.createOnlineDraft.mockResolvedValueOnce({
      success: true,
      data: { id: "ord_quote_2" },
    });
    mocks.createOrder.mockResolvedValueOnce({
      success: true,
      data: {
        orderId: "order_rzp_quote_2",
        razorpayOrderId: "order_rzp_quote_2",
        amount: 378,
        currency: "INR" as const,
        receipt: "rcpt_quote_2",
        keyId: "rzp_test_quote",
      },
    });

    const second = await repo.createPaymentOrder();

    expect(second.success).toBe(true);
    // A second pending document, and the stale id is NOT adopted.
    expect(mocks.createOnlineDraft).toHaveBeenCalledTimes(2);
    expect(mocks.createOnlineDraft.mock.calls[1][0]).toMatchObject({
      orderId: undefined,
    });
    // The create carries the NEW quote, the NEW document and a NEW key — the
    // old key would resolve to the old intent server-side.
    const sent = mocks.createOrder.mock.calls[1][0] as {
      orderId: string;
      deliveryQuoteId?: string;
      idempotencyKey: string;
    };
    expect(sent.orderId).toBe("ord_quote_2");
    expect(sent.deliveryQuoteId).toBe("q_del_2");
    expect(sent.idempotencyKey).not.toBe(firstKey);
    expect(mocks.createOrder).toHaveBeenCalledTimes(2);
    if (second.success) expect(second.data.orderId).toBe("order_rzp_quote_2");
    expect(usePaymentStore.getState().internalOrderId).toBe("ord_quote_2");
    expect(usePaymentStore.getState().gatewayOrderId).toBe("order_rzp_quote_2");
  });

  it("keeps the SAME key and document when the re-quoted attempt then fails and is retried unchanged", async () => {
    // The retry bug this pins: the "fresh attempt" signal is transient. Once the
    // new-quote call FAILS nothing is recorded for it (`createdCheckout` keeps
    // gatewayOrder: null), so an unchanged retry no longer looks like a fresh
    // attempt. A key derived from that transient flag would roll back to the
    // FIRST attempt's key and re-mint a gateway order for the new document —
    // a duplicate payable order. The key must be derived from the identity the
    // attempt is actually bound to (checkout identity + document id), which is
    // stable across the failure.
    const repo = new PaymentRepository();
    const first = await repo.createPaymentOrder();
    expect(first.success).toBe(true);
    const firstKey = (mocks.createOrder.mock.calls[0][0] as { idempotencyKey: string })
      .idempotencyKey;

    useCheckoutStore.setState({
      checkoutFees: {
        status: "ready",
        orderType: "delivery",
        packagingFee: 15,
        deliveryFee: 63,
        deliveryQuoteId: "q_del_2",
        provider: "borzo",
        storeId: STORE.id,
        expiresAt: Date.now() + 60_000,
      },
    });
    mocks.createOnlineDraft.mockResolvedValueOnce({
      success: true,
      data: { id: "ord_quote_2" },
    });
    // Ambiguous transport failure: the gateway may or may not have minted.
    mocks.createOrder.mockResolvedValueOnce({
      success: false,
      error: { code: "GATEWAY_ERROR", message: "upstream 5xx", retryable: true },
    });

    const second = await repo.createPaymentOrder();
    expect(second.success).toBe(false);
    expect(mocks.createOnlineDraft).toHaveBeenCalledTimes(2);
    const failedKey = (mocks.createOrder.mock.calls[1][0] as { idempotencyKey: string })
      .idempotencyKey;
    expect(failedKey).not.toBe(firstKey);

    // Unchanged retry: same quote, same context. No new document, and the key
    // must be exactly the one the failed call used so the server can resolve it.
    mocks.createOrder.mockResolvedValueOnce({
      success: true,
      data: {
        orderId: "order_rzp_quote_2",
        razorpayOrderId: "order_rzp_quote_2",
        amount: 378,
        currency: "INR" as const,
        receipt: "rcpt_quote_2",
        keyId: "rzp_test_quote",
      },
    });

    const retry = await repo.createPaymentOrder();

    expect(retry.success).toBe(true);
    expect(mocks.createOnlineDraft).toHaveBeenCalledTimes(2); // same doc
    expect(mocks.createOrder).toHaveBeenCalledTimes(3);
    const retrySent = mocks.createOrder.mock.calls[2][0] as {
      orderId: string;
      deliveryQuoteId?: string;
      idempotencyKey: string;
    };
    expect(retrySent.orderId).toBe("ord_quote_2");
    expect(retrySent.deliveryQuoteId).toBe("q_del_2");
    expect(retrySent.idempotencyKey).toBe(failedKey);
    expect(retrySent.idempotencyKey).not.toBe(firstKey);
    expect(usePaymentStore.getState().internalOrderId).toBe("ord_quote_2");
  });

  it("a RESUMED order re-quoted to a new fare mints a fresh idempotency key on the same document", async () => {
    // The resume bug: stored totals + internal id never change across a
    // re-quote, so the old fingerprint re-sent the SAME key and the server
    // answered the old intent (old amount) while the screen showed the new
    // quote. The quote id/fee must be part of the resume identity.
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
    const repo = new PaymentRepository();

    const first = await repo.createPaymentOrder({
      resumeOrderId: "ord_resume_1",
      resumeOrder,
      deliveryQuoteId: "q_del_1",
    });
    expect(first.success).toBe(true);
    const firstKey = (mocks.createOrder.mock.calls[0][0] as { idempotencyKey: string })
      .idempotencyKey;
    expect(mocks.createOrder.mock.calls[0][0]).toMatchObject({
      orderId: "ord_resume_1",
      deliveryQuoteId: "q_del_1",
    });

    // Re-quote: new quote id + fee (the screen now shows the new fare).
    useCheckoutStore.setState({
      checkoutFees: {
        status: "ready",
        orderType: "delivery",
        packagingFee: 15,
        deliveryFee: 63,
        deliveryQuoteId: "q_del_2",
        provider: "borzo",
        storeId: STORE.id,
        expiresAt: Date.now() + 60_000,
      },
    });
    const second = await repo.createPaymentOrder({
      resumeOrderId: "ord_resume_1",
      resumeOrder,
      deliveryQuoteId: "q_del_2",
    });
    expect(second.success).toBe(true);
    const secondSent = mocks.createOrder.mock.calls[1][0] as {
      orderId: string;
      deliveryQuoteId?: string;
      idempotencyKey: string;
    };
    expect(secondSent.orderId).toBe("ord_resume_1"); // same document, no new draft
    expect(secondSent.deliveryQuoteId).toBe("q_del_2");
    expect(secondSent.idempotencyKey).not.toBe(firstKey); // fresh attempt, not the old intent
    expect(mocks.createOnlineDraft).not.toHaveBeenCalled();

    // Unchanged retry at the new quote keeps the new key.
    const retry = await repo.createPaymentOrder({
      resumeOrderId: "ord_resume_1",
      resumeOrder,
      deliveryQuoteId: "q_del_2",
    });
    expect(retry.success).toBe(true);
    expect((mocks.createOrder.mock.calls[2][0] as { idempotencyKey: string }).idempotencyKey).toBe(
      secondSent.idempotencyKey,
    );
  });

  it("after a reload, an unchanged quote re-derives the same key and a changed quote a new one", async () => {
    // P1 reload path: a fresh repository has no cached key, so the key must be
    // re-derived from the checkout identity. Same quote + same durable draft
    // → same key (server resolves the existing intent, no second payable
    // order); a re-quote retires the draft for a fresh document → new key.
    const firstRepo = new PaymentRepository();
    await firstRepo.createPaymentOrder();
    const firstKey = (mocks.createOrder.mock.calls[0][0] as { idempotencyKey: string })
      .idempotencyKey;

    usePaymentStore.getState().reset();
    const reloadedRepo = new PaymentRepository();
    await reloadedRepo.createPaymentOrder();
    expect((mocks.createOrder.mock.calls[1][0] as { idempotencyKey: string }).idempotencyKey).toBe(
      firstKey,
    );
    expect(mocks.createOrder.mock.calls[1][0]).toMatchObject({ orderId: "ord_quote_1" });

    useCheckoutStore.setState({
      checkoutFees: {
        status: "ready",
        orderType: "delivery",
        packagingFee: 15,
        deliveryFee: 63,
        deliveryQuoteId: "q_del_2",
        provider: "borzo",
        storeId: STORE.id,
        expiresAt: Date.now() + 60_000,
      },
    });
    mocks.createOnlineDraft.mockResolvedValueOnce({
      success: true,
      data: { id: "ord_quote_2" },
    });
    const reloadedRepo2 = new PaymentRepository();
    usePaymentStore.getState().reset();
    await reloadedRepo2.createPaymentOrder();
    const requoted = mocks.createOrder.mock.calls[2][0] as {
      orderId: string;
      deliveryQuoteId?: string;
      idempotencyKey: string;
    };
    expect(requoted.orderId).toBe("ord_quote_2");
    expect(requoted.deliveryQuoteId).toBe("q_del_2");
    expect(requoted.idempotencyKey).not.toBe(firstKey);
  });
});
