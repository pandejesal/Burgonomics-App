/** @vitest-environment jsdom */
/**
 * CUS-09 — "already persisted" at the repository boundary.
 *
 * Order birth is server-only. The repository records the server draft and
 * gateway intent it already created and reuses them: one
 * `orders/{id}` document and one Razorpay order per attempt. A genuine
 * first-attempt persist failure still returns PERSIST_FAILED and records
 * nothing, so a real retry is still allowed.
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
const authEpochFixture = vi.hoisted(() => ({ value: 0 }));
vi.mock("@/features/auth/state/authStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/auth/state/authStore")>();
  return { ...actual, currentIdentityEpoch: () => authEpochFixture.value };
});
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
import {
  usePaymentStore,
  persistPaymentReconciliation,
  clearPaymentReconciliation,
} from "@/features/payments/state/paymentStore";
import { useCheckoutStore } from "@/features/checkout/state/checkoutStore";
import { useAddressStore, type Address } from "@/features/addresses";

const STORE = {
  id: "demo",
  name: "Burgonomics DEMO",
  lat: 21.15,
  lng: 72.77,
  isOpen: true,
  pricing: { minOrderAmount: 0 },
} as unknown as Store;

const gatewayOrder = {
  orderId: "order_rzp_1",
  razorpayOrderId: "order_rzp_1",
  amount: 26,
  currency: "INR" as const,
  receipt: "rcpt_cus09",
  keyId: "rzp_test_cus09",
};

beforeEach(() => {
  vi.clearAllMocks();
  authEpochFixture.value = 0;
  mocks.calculateTotals.mockResolvedValue({
    success: true,
    data: {
      subtotal: 10,
      taxes: 0.5,
      packingFee: 20,
      deliveryFee: 0,
      promoDiscount: 0,
      loyaltyDiscount: 0,
      grandTotal: 30,
    },
  });
  mocks.prepareCheckout.mockResolvedValue({
    success: true,
    data: { checkoutToken: "chk_token_1" },
  });
  mocks.createOnlineDraft.mockResolvedValue({
    success: true,
    data: { id: "ord_created_1" },
  });
  mocks.markPaymentFailed.mockResolvedValue({ success: true, data: null });
  mocks.createOrder.mockResolvedValue({ success: true, data: gatewayOrder });

  useCartStore.setState({
    lines: [
      {
        lineId: "l1",
        productId: "prod_demo_30653",
        name: "Matar Mushroom Rice Bowl",
        storeId: STORE.id,
        quantity: 1,
        unitPrice: 10,
        price: 10,
        availability: "available",
        modifiers: [],
      },
    ],
    storeId: STORE.id,
    status: "ready",
    promo: null,
  });
  useStoreSelection.setState({ activeStore: STORE, fulfillment: "takeaway" });
  useAuthStore.setState({
    status: "authenticated",
    user: { id: "usr_cus09", phone: "+919106515036", name: "Test" },
    accessToken: "access",
    refreshToken: "refresh",
  });
  useCheckoutStore.setState({ tipAmount: 0, loyaltyPointsToRedeem: 0, orderNotes: "qa_e2e3" });
  usePaymentStore.getState().reset();
});

describe("CUS-09 — one orders/{id} and one Razorpay order per checkout", () => {
  it("does not reuse a cached gateway order after a kitchen-note change", async () => {
    const repo = new PaymentRepository();
    const first = await repo.createPaymentOrder();
    expect(first.success).toBe(true);
    expect(mocks.createOrder).toHaveBeenCalledTimes(1);

    useCheckoutStore.setState({ orderNotes: "no onions, allergy: peanut" });
    const second = await repo.createPaymentOrder();
    expect(second.success).toBe(true);
    expect(mocks.createOrder).toHaveBeenCalledTimes(2);
  });

  it("reuses the checkout it already created instead of writing the order again", async () => {
    const repo = new PaymentRepository();

    const first = await repo.createPaymentOrder();
    expect(first.success).toBe(true);
    expect(mocks.createOnlineDraft).toHaveBeenCalledTimes(1);
    expect(mocks.createOrder).toHaveBeenCalledTimes(1);
    if (first.success) expect(first.data.amount).toBe(26);

    // Re-entry from the same checkout (reprice acceptance / retry): no second
    // order document write, no second gateway order.
    const second = await repo.createPaymentOrder();

    expect(second.success).toBe(true);
    expect(mocks.createOnlineDraft).toHaveBeenCalledTimes(1);
    expect(mocks.createOrder).toHaveBeenCalledTimes(1);
    if (second.success) {
      expect(second.data.orderId).toBe("order_rzp_1");
      expect(second.data.amount).toBe(26);
    }
    expect(usePaymentStore.getState().internalOrderId).toBe("ord_created_1");
    expect(usePaymentStore.getState().gatewayOrderId).toBe("order_rzp_1");
  });

  it("never hands back a DISCOUNTED cached gateway order locally — the retry re-authorizes server-side", async () => {
    // The guard reads the normalized `pricing.discount`; the transport now
    // carries it, so a discounted order must NOT be served from the one-call
    // cache. The retry still reuses the same draft + idempotency key.
    mocks.createOrder.mockResolvedValue({
      success: true,
      data: { ...gatewayOrder, pricing: { discount: 40, grandTotal: 26 } },
    });
    const repo = new PaymentRepository();

    const first = await repo.createPaymentOrder();
    expect(first.success).toBe(true);
    if (first.success) expect(first.data.pricing?.discount).toBe(40);
    expect(mocks.createOrder).toHaveBeenCalledTimes(1);

    const second = await repo.createPaymentOrder();

    expect(second.success).toBe(true);
    expect(mocks.createOrder).toHaveBeenCalledTimes(2); // server re-checked the coupon slot
    expect(mocks.createOnlineDraft).toHaveBeenCalledTimes(1); // same document
    expect(mocks.createOrder.mock.calls[1][0]).toMatchObject({ orderId: "ord_created_1" });
    expect(mocks.createOrder.mock.calls[1][0].idempotencyKey).toBe(
      mocks.createOrder.mock.calls[0][0].idempotencyKey,
    );
  });

  it("a reload-equivalent retry (fresh repository) re-derives the SAME idempotency key", async () => {
    // P1: the key used to live only in the repository instance's memory, so a
    // reload minted a second payable Razorpay order for the same internal
    // order. The durable pending draft returns the same id; the key must be
    // a pure function of (fingerprint, internalOrderId) so a fresh instance
    // derives the identical key and the server resolves the existing intent.
    const firstRepo = new PaymentRepository();
    const first = await firstRepo.createPaymentOrder();
    expect(first.success).toBe(true);
    const firstKey = (mocks.createOrder.mock.calls[0][0] as { idempotencyKey: string })
      .idempotencyKey;
    expect(firstKey).toMatch(/^chk_[0-9a-f]{32}$/);

    // Reload: repository instance and payment store state are gone; only the
    // persisted cart/checkout and the durable draft id survive.
    usePaymentStore.getState().reset();
    const reloadedRepo = new PaymentRepository();
    const retry = await reloadedRepo.createPaymentOrder();

    expect(retry.success).toBe(true);
    expect(mocks.createOrder).toHaveBeenCalledTimes(2);
    expect(mocks.createOrder.mock.calls[1][0]).toMatchObject({ orderId: "ord_created_1" });
    expect((mocks.createOrder.mock.calls[1][0] as { idempotencyKey: string }).idempotencyKey).toBe(
      firstKey,
    );
  });

  it("a changed basket after reload derives a NEW idempotency key", async () => {
    const firstRepo = new PaymentRepository();
    await firstRepo.createPaymentOrder();
    const firstKey = (mocks.createOrder.mock.calls[0][0] as { idempotencyKey: string })
      .idempotencyKey;

    usePaymentStore.getState().reset();
    useCartStore.setState((state) => ({
      lines: state.lines.map((line) => ({ ...line, quantity: 2 })),
    }));
    const reloadedRepo = new PaymentRepository();
    const changed = await reloadedRepo.createPaymentOrder();

    expect(changed.success).toBe(true);
    expect(mocks.createOrder).toHaveBeenCalledTimes(2);
    expect(
      (mocks.createOrder.mock.calls[1][0] as { idempotencyKey: string }).idempotencyKey,
    ).not.toBe(firstKey);
  });

  it("a coupon checkout re-authorizes server-side even when the response carried no pricing", async () => {
    // Legacy builds dropped `pricing` in normalization; the coupon code on
    // the checkout itself must still defeat the local cache.
    useCartStore.setState({
      promo: { offerId: "off_1", code: "SAVE40", discount: 40 } as never,
    });
    const repo = new PaymentRepository();

    const first = await repo.createPaymentOrder();
    expect(first.success).toBe(true);
    expect(mocks.createOrder).toHaveBeenCalledTimes(1);

    const second = await repo.createPaymentOrder();

    expect(second.success).toBe(true);
    expect(mocks.createOrder).toHaveBeenCalledTimes(2);
    expect(mocks.createOnlineDraft).toHaveBeenCalledTimes(1);
  });

  it("retries the gateway for the SAME persisted order when the first create call failed", async () => {
    // Live run 2: the order document was written, then createPaymentOrder
    // answered 500. The retry must not rewrite the document.
    mocks.createOrder.mockResolvedValueOnce({
      success: false,
      error: { code: "GATEWAY_ERROR", message: "upstream 500", retryable: true },
    });
    const repo = new PaymentRepository();

    const first = await repo.createPaymentOrder();
    expect(first.success).toBe(false);
    expect(mocks.createOnlineDraft).toHaveBeenCalledTimes(1);

    const retry = await repo.createPaymentOrder();

    expect(retry.success).toBe(true);
    expect(mocks.createOnlineDraft).toHaveBeenCalledTimes(1); // no rewrite
    expect(mocks.createOrder).toHaveBeenCalledTimes(2); // gateway retried
    // The gateway order is bound to the order document that already exists.
    expect(mocks.createOrder.mock.calls[1][0]).toMatchObject({ orderId: "ord_created_1" });
  });

  it("a genuine first-attempt persist failure still surfaces PERSIST_FAILED and records nothing", async () => {
    mocks.createOnlineDraft.mockResolvedValueOnce({
      success: false,
      error: {
        code: "PERSIST_FAILED",
        message: "We couldn't save your order, so the kitchen never received it.",
        retryable: true,
      },
    });
    const repo = new PaymentRepository();

    const failed = await repo.createPaymentOrder();

    expect(failed.success).toBe(false);
    if (!failed.success) expect(failed.error.code).toBe("PERSIST_FAILED");
    expect(mocks.createOrder).not.toHaveBeenCalled();
    expect(usePaymentStore.getState().internalOrderId).toBeNull();

    // Nothing was recorded, so the retry is a genuine create — not a silent ok.
    const retry = await repo.createPaymentOrder();
    expect(retry.success).toBe(true);
    expect(mocks.createOnlineDraft).toHaveBeenCalledTimes(2);
    expect(mocks.createOrder).toHaveBeenCalledTimes(1);
  });
});

describe("account fence — auth changes mid-flight return AUTH_CHANGED and write nothing", () => {
  type Deferred<T> = {
    promise: Promise<T>;
    resolve: (value: T) => void;
  };
  function deferred<T>(): Deferred<T> {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => {
      resolve = res;
    });
    return { promise, resolve };
  }
  const totals = () => ({
    success: true as const,
    data: {
      subtotal: 10,
      taxes: 0.5,
      packingFee: 20,
      deliveryFee: 0,
      promoDiscount: 0,
      loyaltyDiscount: 0,
      grandTotal: 30,
    },
  });
  function switchAccount(id: string) {
    useAuthStore.setState({
      status: "authenticated",
      user: { id, phone: "+919811111111", name: "Other" },
      accessToken: `access_${id}`,
      refreshToken: `refresh_${id}`,
    });
  }

  it("returns AUTH_CHANGED when the account switches during calculateTotals", async () => {
    const pendingTotals = deferred<ReturnType<typeof totals>>();
    mocks.calculateTotals.mockReturnValueOnce(pendingTotals.promise);
    const repo = new PaymentRepository();
    const pending = repo.createPaymentOrder();
    await vi.waitFor(() => expect(mocks.calculateTotals).toHaveBeenCalledTimes(1));

    switchAccount("usr_other");
    pendingTotals.resolve(totals());
    const res = await pending;

    expect(res.success).toBe(false);
    if (!res.success) expect(res.error.code).toBe("AUTH_CHANGED");
    expect(mocks.createOnlineDraft).not.toHaveBeenCalled();
    expect(mocks.createOrder).not.toHaveBeenCalled();
    expect(usePaymentStore.getState().internalOrderId).toBeNull();
    expect(usePaymentStore.getState().gatewayOrderId).toBeNull();
  });

  it("returns AUTH_CHANGED when the account switches during createOnlineDraft", async () => {
    const draft = deferred<{ success: true; data: { id: string } }>();
    mocks.createOnlineDraft.mockReturnValueOnce(draft.promise);
    const repo = new PaymentRepository();
    const pending = repo.createPaymentOrder();
    await vi.waitFor(() => expect(mocks.createOnlineDraft).toHaveBeenCalledTimes(1));

    switchAccount("usr_other");
    draft.resolve({ success: true, data: { id: "ord_late" } });
    const res = await pending;

    expect(res.success).toBe(false);
    if (!res.success) expect(res.error.code).toBe("AUTH_CHANGED");
    expect(mocks.createOrder).not.toHaveBeenCalled();
    expect(usePaymentStore.getState().internalOrderId).toBeNull();
    expect(usePaymentStore.getState().gatewayOrderId).toBeNull();
  });

  it("returns AUTH_CHANGED when the account switches during createOrder and never binds the gateway id", async () => {
    const gateway = deferred<{ success: true; data: typeof gatewayOrder }>();
    mocks.createOrder.mockReturnValueOnce(gateway.promise);
    const repo = new PaymentRepository();
    const pending = repo.createPaymentOrder();
    await vi.waitFor(() => expect(mocks.createOrder).toHaveBeenCalledTimes(1));

    switchAccount("usr_other");
    gateway.resolve({ success: true, data: gatewayOrder });
    const res = await pending;

    expect(res.success).toBe(false);
    if (!res.success) expect(res.error.code).toBe("AUTH_CHANGED");
    expect(usePaymentStore.getState().internalOrderId).toBeNull();
    expect(usePaymentStore.getState().gatewayOrderId).toBeNull();
  });

  it("resets createdCheckout on auth uid change so an old draft/gateway is never replayed to a new account", async () => {
    const repo = new PaymentRepository();
    const originalLines = structuredClone(useCartStore.getState().lines);
    const first = await repo.createPaymentOrder();
    expect(first.success).toBe(true);
    expect(mocks.createOnlineDraft).toHaveBeenCalledTimes(1);
    expect(mocks.createOrder).toHaveBeenCalledTimes(1);

    switchAccount("usr_other");
    // Restore the identical basket/notes under the new account so ONLY the
    // repository's cached createdCheckout could make the fingerprint match.
    useCartStore.setState({
      lines: originalLines,
      storeId: STORE.id,
      status: "ready",
      promo: null,
    });
    useCheckoutStore.setState({ orderNotes: "qa_e2e3" });

    const second = await repo.createPaymentOrder({ internalOrderId: "ord_created_1" });

    expect(second.success).toBe(true);
    expect(mocks.createOnlineDraft).toHaveBeenCalledTimes(2);
    expect(mocks.createOrder).toHaveBeenCalledTimes(2);
  });

  it("fences same-uid re-login via identity epoch while a gateway call is in flight", async () => {
    const gateway = deferred<{ success: true; data: typeof gatewayOrder }>();
    mocks.createOrder.mockReturnValueOnce(gateway.promise);
    const repo = new PaymentRepository();
    const pending = repo.createPaymentOrder();
    await vi.waitFor(() => expect(mocks.createOrder).toHaveBeenCalledTimes(1));

    // Same uid: no onAuthUidChange emission, but verifyOtp advances identityEpoch.
    authEpochFixture.value += 1;
    useAuthStore.setState({
      status: "authenticated",
      user: { id: "usr_cus09", phone: "+919106515036", name: "Test" },
      accessToken: "access_relogin",
      refreshToken: "refresh_relogin",
    });
    gateway.resolve({ success: true, data: gatewayOrder });
    const res = await pending;

    expect(res.success).toBe(false);
    if (!res.success) expect(res.error.code).toBe("AUTH_CHANGED");
    expect(usePaymentStore.getState().internalOrderId).toBeNull();
    expect(usePaymentStore.getState().gatewayOrderId).toBeNull();
  });

  it("drops cached checkout on same-uid re-login epoch advance even without a uid change", async () => {
    const repo = new PaymentRepository();
    const originalLines = structuredClone(useCartStore.getState().lines);
    const first = await repo.createPaymentOrder();
    expect(first.success).toBe(true);
    expect(mocks.createOnlineDraft).toHaveBeenCalledTimes(1);
    expect(mocks.createOrder).toHaveBeenCalledTimes(1);

    authEpochFixture.value += 1;
    useCartStore.setState({
      lines: originalLines,
      storeId: STORE.id,
      status: "ready",
      promo: null,
    });
    useCheckoutStore.setState({ orderNotes: "qa_e2e3" });

    const second = await repo.createPaymentOrder({ internalOrderId: "ord_created_1" });
    expect(second.success).toBe(true);
    expect(mocks.createOnlineDraft).toHaveBeenCalledTimes(2);
    expect(mocks.createOrder).toHaveBeenCalledTimes(2);
  });

  it("rehydrates the same uid's durable reconciliation after a same-uid epoch reset", async () => {
    const repo = new PaymentRepository();
    const first = await repo.createPaymentOrder();
    expect(first.success).toBe(true);

    persistPaymentReconciliation("usr_cus09", {
      internalOrderId: "ord_recon",
      gatewayOrderId: "order_recon",
      reason: "gateway_return_pending",
    });
    usePaymentStore.getState().reset();
    expect(usePaymentStore.getState().reconciliationPending).toBe(false);

    authEpochFixture.value += 1;
    useAuthStore.setState({
      status: "authenticated",
      user: { id: "usr_cus09", phone: "+919106515036", name: "Test" },
      accessToken: "access_recon",
      refreshToken: "refresh_recon",
    });

    const state = usePaymentStore.getState();
    expect(state.reconciliationPending).toBe(true);
    expect(state.reconciliationReason).toBe("gateway_return_pending");
    expect(state.internalOrderId).toBe("ord_recon");
    expect(state.gatewayOrderId).toBe("order_recon");

    // Do not leak the durable guard into later tests in this file.
    clearPaymentReconciliation("usr_cus09");
    usePaymentStore.getState().reset();
  });
});

describe("D1 — changed mode/drop pin never reuses the previous checkout", () => {
  const takeawayGateway = {
    orderId: "order_rzp_takeaway",
    razorpayOrderId: "order_rzp_takeaway",
    amount: 30,
    currency: "INR" as const,
    receipt: "rcpt_takeaway",
    keyId: "rzp_test_cus09",
  };
  const movedPinGateway = {
    orderId: "order_rzp_moved",
    razorpayOrderId: "order_rzp_moved",
    amount: 30,
    currency: "INR" as const,
    receipt: "rcpt_moved",
    keyId: "rzp_test_cus09",
  };

  const deliveryAddress = (overrides: Partial<Address> = {}): Address => ({
    id: "addr_cus09",
    label: "home",
    line1: "1 Test Street",
    city: "Surat",
    pincode: "395007",
    lat: 21.15,
    lng: 72.77,
    isDefault: true,
    ...overrides,
  });

  function seedDeliveryAddress(address: Address) {
    useAddressStore.setState({ addresses: [address], selectedId: address.id });
    useCheckoutStore.setState({
      checkoutFees: {
        status: "ready",
        orderType: "delivery",
        packagingFee: 20,
        deliveryFee: 0,
        deliveryQuoteId: "q_del_ctx",
        provider: "test",
        expiresAt: Date.now() + 60_000,
      },
    });
  }

  // Distinct returned document + gateway ids make a reuse detectable: the
  // defect this covers adopted `ord_created_1`/`order_rzp_1` for a checkout the
  // customer had already changed. The outer `vi.clearAllMocks()` clears call
  // history only, so an unconsumed `...Once` from a PREVIOUS case would leak
  // into the next one; reset the two mocks to their defaults here.
  beforeEach(() => {
    mocks.createOnlineDraft.mockReset();
    mocks.createOrder.mockReset();
    mocks.createOnlineDraft.mockResolvedValue({
      success: true,
      data: { id: "ord_created_1" },
    });
    mocks.createOrder.mockResolvedValue({ success: true, data: gatewayOrder });
    useAddressStore.setState({ addresses: [], selectedId: null });
  });

  it("delivery → takeaway mints a fresh pending document and gateway order", async () => {
    seedDeliveryAddress(deliveryAddress());
    useStoreSelection.setState({ activeStore: STORE, fulfillment: "delivery" });
    const repo = new PaymentRepository();

    const delivery = await repo.createPaymentOrder();
    expect(delivery.success).toBe(true);
    expect(mocks.createOnlineDraft).toHaveBeenCalledTimes(1);
    expect(mocks.createOrder.mock.calls[0][0]).toMatchObject({ orderId: "ord_created_1" });
    expect(usePaymentStore.getState().internalOrderId).toBe("ord_created_1");
    expect(usePaymentStore.getState().gatewayOrderId).toBe("order_rzp_1");

    // The customer switches to takeaway on the same basket.
    mocks.createOnlineDraft.mockResolvedValueOnce({
      success: true,
      data: { id: "ord_created_2" },
    });
    mocks.createOrder.mockResolvedValueOnce({ success: true, data: takeawayGateway });
    useStoreSelection.setState({ activeStore: STORE, fulfillment: "takeaway" });

    const takeaway = await repo.createPaymentOrder();

    expect(takeaway.success).toBe(true);
    // A new document is written — the delivery doc still carries the old mode.
    expect(mocks.createOnlineDraft).toHaveBeenCalledTimes(2);
    // ...and the stale id is NOT adopted as its confirmed order.
    expect(mocks.createOnlineDraft.mock.calls[1][0]).toMatchObject({
      orderId: undefined,
    });
    expect(mocks.createOrder).toHaveBeenCalledTimes(2);
    expect(mocks.createOrder.mock.calls[1][0]).toMatchObject({
      orderId: "ord_created_2",
      orderType: "takeaway",
    });
    // The old gateway order is never handed back for the new checkout.
    expect(mocks.createOrder.mock.calls[1][0].orderId).not.toBe("ord_created_1");
    if (takeaway.success) {
      expect(takeaway.data.orderId).toBe("order_rzp_takeaway");
    }
    expect(usePaymentStore.getState().internalOrderId).toBe("ord_created_2");
    expect(usePaymentStore.getState().gatewayOrderId).toBe("order_rzp_takeaway");
  });

  it("a moved delivery drop pin is a new checkout, not a reuse", async () => {
    seedDeliveryAddress(deliveryAddress());
    useStoreSelection.setState({ activeStore: STORE, fulfillment: "delivery" });
    const repo = new PaymentRepository();

    const first = await repo.createPaymentOrder();
    expect(first.success).toBe(true);
    expect(usePaymentStore.getState().internalOrderId).toBe("ord_created_1");

    mocks.createOnlineDraft.mockResolvedValueOnce({
      success: true,
      data: { id: "ord_created_3" },
    });
    mocks.createOrder.mockResolvedValueOnce({ success: true, data: movedPinGateway });
    // Same mode, same basket — only the drop pin moved.
    seedDeliveryAddress(deliveryAddress({ id: "addr_cus09_moved", lat: 21.19, lng: 72.79 }));

    const moved = await repo.createPaymentOrder();

    expect(moved.success).toBe(true);
    expect(mocks.createOnlineDraft).toHaveBeenCalledTimes(2);
    expect(mocks.createOnlineDraft.mock.calls[1][0]).toMatchObject({
      orderId: undefined,
    });
    expect(mocks.createOrder).toHaveBeenCalledTimes(2);
    expect(mocks.createOrder.mock.calls[1][0]).toMatchObject({ orderId: "ord_created_3" });
    if (moved.success) expect(moved.data.orderId).toBe("order_rzp_moved");
    expect(usePaymentStore.getState().internalOrderId).toBe("ord_created_3");
    expect(usePaymentStore.getState().gatewayOrderId).toBe("order_rzp_moved");
  });

  it("a changed address detail at the SAME pin is a new checkout, not a reuse", async () => {
    seedDeliveryAddress(deliveryAddress({ line2: "Flat 2A", contactName: "Asha" }));
    useStoreSelection.setState({ activeStore: STORE, fulfillment: "delivery" });
    const repo = new PaymentRepository();

    const first = await repo.createPaymentOrder();
    expect(first.success).toBe(true);
    expect(usePaymentStore.getState().internalOrderId).toBe("ord_created_1");

    mocks.createOnlineDraft.mockResolvedValueOnce({
      success: true,
      data: { id: "ord_created_4" },
    });
    mocks.createOrder.mockResolvedValueOnce({ success: true, data: movedPinGateway });
    // Same id, same line1, same coordinates — only the flat/contact changed, so
    // a pin-only recipe would have adopted the old pending document.
    seedDeliveryAddress(
      deliveryAddress({ line2: "Flat 9B", contactName: "Ravi", contactPhone: "+919000000009" }),
    );

    const changed = await repo.createPaymentOrder();

    expect(changed.success).toBe(true);
    expect(mocks.createOnlineDraft).toHaveBeenCalledTimes(2);
    expect(mocks.createOnlineDraft.mock.calls[1][0]).toMatchObject({
      orderId: undefined,
    });
    expect(mocks.createOrder).toHaveBeenCalledTimes(2);
    expect(mocks.createOrder.mock.calls[1][0]).toMatchObject({ orderId: "ord_created_4" });
    if (changed.success) expect(changed.data.orderId).toBe("order_rzp_moved");
    expect(usePaymentStore.getState().internalOrderId).toBe("ord_created_4");
    expect(usePaymentStore.getState().gatewayOrderId).toBe("order_rzp_moved");
  });

  it("takeaway is unaffected by a changed, unused selected address", async () => {
    // Off-delivery the address is not part of the order, so editing it must not
    // invalidate the pending takeaway document (no duplicate order).
    seedDeliveryAddress(deliveryAddress());
    useStoreSelection.setState({ activeStore: STORE, fulfillment: "takeaway" });
    const repo = new PaymentRepository();

    const first = await repo.createPaymentOrder();
    expect(first.success).toBe(true);
    expect(mocks.createOnlineDraft).toHaveBeenCalledTimes(1);

    seedDeliveryAddress(deliveryAddress({ id: "addr_other", line1: "2 Other Road", lat: 21.2 }));
    const again = await repo.createPaymentOrder();

    expect(again.success).toBe(true);
    expect(mocks.createOnlineDraft).toHaveBeenCalledTimes(1);
    expect(mocks.createOrder).toHaveBeenCalledTimes(1);
    expect(usePaymentStore.getState().internalOrderId).toBe("ord_created_1");
    expect(usePaymentStore.getState().gatewayOrderId).toBe("order_rzp_1");
  });

  it("the same context still reuses its own document and gateway order", async () => {
    seedDeliveryAddress(deliveryAddress());
    useStoreSelection.setState({ activeStore: STORE, fulfillment: "delivery" });
    const repo = new PaymentRepository();

    await repo.createPaymentOrder();
    const again = await repo.createPaymentOrder();

    expect(again.success).toBe(true);
    expect(mocks.createOnlineDraft).toHaveBeenCalledTimes(1);
    expect(mocks.createOrder).toHaveBeenCalledTimes(1);
    expect(usePaymentStore.getState().internalOrderId).toBe("ord_created_1");
    expect(usePaymentStore.getState().gatewayOrderId).toBe("order_rzp_1");
  });
});
