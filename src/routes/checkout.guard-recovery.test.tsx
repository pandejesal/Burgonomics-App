/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * Regression — two checkout defects:
 *
 * 1. Guard ownership: a submission that released its re-entry guard (finalized
 *    success) kept passing `ownsGuard` because release never retired the
 *    active submission. A late/duplicate gateway callback could therefore
 *    re-verify, re-finalize, or flip a settled success to failed. Released
 *    submissions must own nothing; late callbacks are ignored before any
 *    persist/verify.
 * 2. Zero-due recovery cart scope: a recovered zero-due order for the SAME
 *    basket never cleared the cart (the basket stayed payable), while a
 *    recovered attempt for a DIFFERENT basket must still never clear the
 *    newer cart. Same-basket + unchanged scope clears; different basket
 *    does not.
 */

const UID = "cust_guard";
const RESULT = {
  orderId: "order_rzp_guard",
  paymentId: "pay_guard",
  signature: "sig_guard",
  method: "online",
  internalOrderId: "ord_internal_guard",
};

type GatewayHandlers = {
  onSuccess: (r: Record<string, unknown>) => Promise<void>;
  onFailure: (e: { code: string }) => void;
  onCancel: () => void;
};

const fixture = vi.hoisted(() => {
  const lines = [{ lineId: "l1", name: "Test Burger", quantity: 1, unitPrice: 199 }];
  const cartState = { lines, promo: null, priceLockExpiresAt: null };
  return {
    lines,
    cartState,
    fulfillment: "delivery" as "delivery" | "takeaway" | "dinein",
    auth: { uid: "cust_guard", epoch: 0 },
    cart: {
      calculateTotals: vi.fn(),
      validateCart: vi.fn(),
      clear: vi.fn(async () => ({ success: true })),
    },
    createOrder: vi.fn(),
    pendingCashAttempt: vi.fn(),
    finalizePaidOrder: vi.fn(),
    markPaymentFailed: vi.fn(async () => ({ success: true })),
    createPaymentOrder: vi.fn(),
    verifyPayment: vi.fn(),
    initializeRazorpay: vi.fn(async () => {}),
    openCheckout: vi.fn(),
    gatewayHandlers: null as GatewayHandlers | null,
    navigate: vi.fn(),
    toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
  };
});

vi.mock("sonner", () => ({
  toast: { success: fixture.toast.success, error: fixture.toast.error, info: fixture.toast.info },
}));
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: (path: string) => (opts: Record<string, unknown>) => ({
    ...opts,
    options: opts,
    _$path: path,
  }),
  useNavigate: () => fixture.navigate,
  Link: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
}));
vi.mock("@/shared/layouts/AppShell", () => ({
  AppShell: ({
    children,
    bottomSlot,
  }: {
    children: React.ReactNode;
    bottomSlot?: React.ReactNode;
  }) => (
    <main data-testid="app-shell">
      {children}
      {bottomSlot}
    </main>
  ),
}));
vi.mock("@/shared/components/feedback/KitchenClosedBanner", () => ({
  KitchenClosedBanner: () => null,
}));
vi.mock("motion/react", () => ({
  motion: new Proxy(
    {},
    {
      get: () => (props: { children?: React.ReactNode }) => <div>{props.children}</div>,
    },
  ),
  AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useReducedMotion: () => false,
}));
vi.mock("@/shared/hooks/useHydrated", () => ({ useHydrated: () => true }));
vi.mock("@/shared/hooks/useKitchenHours", () => ({
  useKitchenHours: () => ({ isOpen: true, isClosed: false }),
}));
vi.mock("@/core/state/appConfigStore", () => ({
  useAppConfig: Object.assign(
    (select: (s: { isOnline: boolean }) => unknown) => select({ isOnline: true }),
    { getState: () => ({ isOnline: true }) },
  ),
}));
vi.mock("@/core/services/haptics", () => ({
  HapticService: {
    impact: vi.fn(async () => {}),
    selection: vi.fn(),
    notification: vi.fn(async () => {}),
  },
}));
vi.mock("@/core/services/audio", () => ({
  AudioService: { playClick: vi.fn(), playSuccess: vi.fn() },
}));
vi.mock("@/core/logging/logger", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("@/features/cart", () => ({
  cartRepository: fixture.cart,
  useCartStore: Object.assign(
    (select: (s: typeof fixture.cartState) => unknown) => select(fixture.cartState),
    { getState: () => fixture.cartState },
  ),
  selectItemCount: (s: { lines: unknown[] }) => s.lines.length,
  PromoInput: ({ onChanged }: { onChanged: () => void }) => (
    <button type="button" onClick={() => onChanged()}>
      Refresh bill
    </button>
  ),
}));
vi.mock("@/features/checkout", async () => {
  const actual = await vi.importActual<typeof import("@/features/checkout")>("@/features/checkout");
  return {
    ...actual,
    AddressSelector: () => null,
    FulfillmentDetailsCard: () => null,
    PaymentMethodSelector: () => null,
    ReviewItemsList: () => null,
  };
});
vi.mock("@/features/checkout/components/QuickAuthSheet", () => ({ QuickAuthSheet: () => null }));
vi.mock("@/features/stores/state/storeStore", () => {
  const state = {
    activeStore: {
      id: "store-A",
      name: "Surat Vesu",
      lat: 21.15,
      lng: 72.77,
      pricing: {},
      isOpen: true,
      etaMinutes: 20,
      supports: { delivery: true, takeaway: true, dineIn: false },
    },
    get fulfillment() {
      return fixture.fulfillment;
    },
    setFulfillment: vi.fn(),
  };
  return {
    useStoreSelection: Object.assign((select: (s: typeof state) => unknown) => select(state), {
      getState: () => state,
    }),
    storeSupportsFulfillment: (
      store: { supports?: { delivery?: boolean; takeaway?: boolean; dineIn?: boolean } } | null,
      mode: string | null,
    ) => {
      if (!store || !mode) return false;
      if (mode === "delivery") return store.supports?.delivery === true;
      if (mode === "takeaway") return store.supports?.takeaway === true;
      if (mode === "dinein") return store.supports?.dineIn === true;
      return false;
    },
  };
});
vi.mock("@/features/auth/state/authStore", () => {
  const authState = {
    get user() {
      return { id: fixture.auth.uid, name: "Test Customer", phone: "+910000000000" };
    },
    isBootstrapped: true,
  };
  return {
    currentIdentityEpoch: () => fixture.auth.epoch,
    useAuthStore: Object.assign((select: (s: typeof authState) => unknown) => select(authState), {
      getState: () => authState,
      subscribe: () => () => {},
    }),
    selectIsAuthenticated: (s: { user: unknown }) => !!s.user,
  };
});
vi.mock("@/features/addresses", () => {
  const address = {
    id: "addr_guard",
    label: "home",
    line1: "1 Test Street",
    city: "Surat",
    pincode: "395007",
    lat: 21.15,
    lng: 72.77,
  };
  return {
    useAddressStore: Object.assign(
      (select: (s: unknown) => unknown) =>
        select({ items: [address], selectedId: address.id, select: vi.fn() }),
      { getState: () => ({ items: [address], selectedId: address.id }) },
    ),
    selectAddresses: () => [address],
    selectSelectedAddress: () => address,
  };
});
vi.mock("@/features/loyalty/state/loyaltyStore", () => ({
  useLoyaltyStore: Object.assign(
    (select: (s: { balance: number }) => unknown) => select({ balance: 0 }),
    { getState: () => ({ balance: 0, refreshFromServer: vi.fn(async () => {}) }) },
  ),
}));
vi.mock("@/features/orders", () => ({
  orderRepository: {
    pendingCashAttempt: fixture.pendingCashAttempt,
    createOnlineDraft: fixture.createOrder,
    createCashOrder: fixture.createOrder,
    finalizePaidOrder: fixture.finalizePaidOrder,
    markPaymentFailed: fixture.markPaymentFailed,
  },
}));
vi.mock("@/features/payments", async () => {
  const { usePaymentStore } = await vi.importActual<
    typeof import("@/features/payments/state/paymentStore")
  >("@/features/payments/state/paymentStore");
  return {
    usePaymentStore,
    paymentRepository: {
      createPaymentOrder: fixture.createPaymentOrder,
      verifyPayment: fixture.verifyPayment,
      validateForPayment: vi.fn(async () => ({ success: true, data: { valid: true, issues: [] } })),
      cancelPayment: vi.fn(async () => ({ success: true })),
    },
    razorpayAdapter: {
      initialize: fixture.initializeRazorpay,
      openCheckout: fixture.openCheckout,
    },
  };
});
vi.mock("@/features/payments/components/PaymentRecoveryPanel", () => ({
  PaymentRecoveryPanel: () => null,
}));
vi.mock("@/features/checkout/services/checkoutQuote", () => ({
  quoteCheckoutFees: vi.fn(async () => ({ status: "ready" })),
}));

import { useCheckoutStore } from "@/features/checkout";
import { usePaymentStore } from "@/features/payments/state/paymentStore";
import { Route as CheckoutRoute } from "./checkout";

const CheckoutPage = (CheckoutRoute as unknown as { options: { component: React.ComponentType } })
  .options.component;

const totals = (subtotal: number, grandTotal: number) => ({
  success: true as const,
  data: {
    subtotal,
    taxes: 0,
    packingFee: 0,
    deliveryFee: 0,
    promoDiscount: 0,
    loyaltyDiscount: 0,
    grandTotal,
  },
});

const onlineOrder = () => ({
  success: true as const,
  data: {
    orderId: "order_rzp_guard",
    amount: 500,
    currency: "INR",
    receipt: "rcpt_guard",
    keyId: "rzp_test_key",
  },
});

const verified = () => ({
  success: true as const,
  data: { verified: true, confirmedOrderId: "ord_paid_guard", paymentId: "pay_guard" },
});

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  fixture.auth.uid = UID;
  fixture.auth.epoch = 0;
  fixture.fulfillment = "delivery";
  fixture.gatewayHandlers = null;
  fixture.cart.calculateTotals.mockReset();
  fixture.cart.validateCart.mockReset();
  fixture.cart.clear.mockReset().mockResolvedValue({ success: true });
  fixture.createOrder.mockReset();
  fixture.pendingCashAttempt.mockReset().mockReturnValue(null);
  fixture.finalizePaidOrder.mockReset();
  fixture.markPaymentFailed.mockReset().mockResolvedValue({ success: true });
  fixture.createPaymentOrder.mockReset();
  fixture.verifyPayment.mockReset();
  fixture.openCheckout.mockReset();
  fixture.initializeRazorpay.mockResolvedValue(undefined);
  fixture.cart.calculateTotals.mockResolvedValue(totals(500, 500));
  fixture.cart.validateCart.mockResolvedValue({ success: true, data: { valid: true, issues: [] } });
  fixture.finalizePaidOrder.mockResolvedValue({ success: true, data: { id: "ord_paid_guard" } });
  localStorage.clear();
  sessionStorage.clear();
  usePaymentStore.getState().reset();
  useCheckoutStore.getState().reset();
  useCheckoutStore.setState({
    checkoutFees: {
      status: "ready",
      orderType: "delivery",
      packagingFee: 0,
      deliveryFee: 0,
      deliveryQuoteId: "q_test",
      provider: "test",
      expiresAt: Date.now() + 3_600_000,
      cashOnDelivery: { enabled: false, maxOrderValuePaise: null },
    },
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

async function mount() {
  await act(async () => root.render(<CheckoutPage />));
}

function payButton(): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll("button")).find((b) =>
    /^pay\b/i.test((b.textContent ?? "").trim()),
  );
  expect(button).toBeDefined();
  return button as HTMLButtonElement;
}

describe("checkout — guard ownership after release", () => {
  it("ignores duplicate onSuccess and late onFailure after a finalized success", async () => {
    fixture.createPaymentOrder.mockResolvedValue(onlineOrder());
    fixture.verifyPayment.mockResolvedValue(verified());
    fixture.openCheckout.mockImplementation(async (handlers: GatewayHandlers) => {
      fixture.gatewayHandlers = handlers;
    });
    usePaymentStore.getState().setMethod("online");
    usePaymentStore.getState().setInternalOrderId("ord_internal_guard");
    usePaymentStore.getState().setGatewayOrderId("order_rzp_guard");
    await mount();

    await act(async () => payButton().click());
    await act(async () => {});
    const handlers = fixture.gatewayHandlers;
    expect(handlers).not.toBeNull();

    await act(async () => {
      await handlers!.onSuccess({ ...RESULT });
    });
    expect(usePaymentStore.getState().status).toBe("success");
    expect(fixture.verifyPayment).toHaveBeenCalledTimes(1);
    expect(fixture.finalizePaidOrder).toHaveBeenCalledTimes(1);
    expect(fixture.navigate).toHaveBeenCalledTimes(1);

    fixture.toast.error.mockClear();
    // Late duplicate success + failure from the settled gateway session.
    await act(async () => {
      await handlers!.onSuccess({ ...RESULT });
    });
    await act(async () => {
      handlers!.onFailure({ code: "PAYMENT_FAILED" });
    });

    expect(fixture.verifyPayment).toHaveBeenCalledTimes(1);
    expect(fixture.finalizePaidOrder).toHaveBeenCalledTimes(1);
    expect(fixture.navigate).toHaveBeenCalledTimes(1);
    expect(usePaymentStore.getState().status).toBe("success");
    expect(fixture.toast.error).not.toHaveBeenCalled();
  });
});

describe("checkout — recovered zero-due cart scope", () => {
  const zeroOrder = (id: string) => ({
    success: true as const,
    data: { id, cashDuePaise: 0 },
  });

  it("clears the cart when a confirmed zero-due recovery matches the live basket", async () => {
    fixture.cart.calculateTotals.mockResolvedValue(totals(0, 0));
    fixture.pendingCashAttempt.mockReturnValue({
      record: {
        confirmed: true,
        orderId: "ord_zero_recovered",
        request: { zeroDueOnly: true },
      },
      matchesBasket: true,
    });
    fixture.createOrder.mockResolvedValue(zeroOrder("ord_zero_recovered"));
    usePaymentStore.getState().setMethod("online");
    await mount();

    await act(async () => payButton().click());
    await act(async () => {});

    expect(fixture.createOrder).toHaveBeenCalledWith({ zeroDueOnly: true });
    expect(fixture.cart.clear).toHaveBeenCalledTimes(1);
    expect(fixture.navigate).toHaveBeenCalledWith({
      to: "/orders/$orderId/track",
      params: { orderId: "ord_zero_recovered" },
      replace: true,
    });
  });

  it("does not clear the newer cart for a recovered zero-due attempt of a different basket", async () => {
    fixture.cart.calculateTotals.mockResolvedValue(totals(0, 0));
    fixture.pendingCashAttempt.mockReturnValue({
      record: {
        confirmed: false,
        orderId: "ord_zero_old",
        request: { zeroDueOnly: true },
      },
      matchesBasket: false,
    });
    fixture.createOrder.mockResolvedValue(zeroOrder("ord_zero_old"));
    usePaymentStore.getState().setMethod("online");
    await mount();

    await act(async () => payButton().click());
    await act(async () => {});

    expect(fixture.createOrder).toHaveBeenCalledWith({ zeroDueOnly: true });
    expect(fixture.cart.clear).not.toHaveBeenCalled();
    expect(fixture.navigate).toHaveBeenCalledWith({
      to: "/orders/$orderId/track",
      params: { orderId: "ord_zero_old" },
      replace: true,
    });
  });
});
