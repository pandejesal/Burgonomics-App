/**
 * Two tabs rechecking the SAME persisted gateway proof must produce exactly
 * ONE server verify + finalize. The losing tab waits on the cross-tab claim and
 * adopts the winner's durable result instead of posting verify again.
 */
/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const UID = "cust_cross_tab";
const PAID_ORDER_ID = "ord_paid_cross";

const fixture = vi.hoisted(() => {
  const lines = [
    {
      lineId: "l1",
      productId: "p1",
      storeId: "store-A",
      name: "Test Burger",
      quantity: 1,
      unitPrice: 199,
      modifiers: [],
    },
  ];
  const cartState = { lines, promo: null, priceLockExpiresAt: null };
  return {
    lines,
    cartState,
    uid: "cust_cross_tab",
    fulfillment: "delivery" as "delivery" | "takeaway" | "dinein",
    cart: {
      calculateTotals: vi.fn(),
      validateCart: vi.fn(),
      clear: vi.fn(async () => ({ success: true })),
    },
    createOrder: vi.fn(),
    finalizePaidOrder: vi.fn(),
    markPaymentFailed: vi.fn(async () => ({ success: true })),
    createPaymentOrder: vi.fn(),
    verifyPayment: vi.fn(),
    reverify: vi.fn(),
    loadPendingGatewayResult: vi.fn(),
    clearPendingGatewayResult: vi.fn(),
    persistPendingGatewayResult: vi.fn(),
    initializeRazorpay: vi.fn(async () => {}),
    openCheckout: vi.fn(),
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
    user: { id: fixture.uid, name: "Test Customer", phone: "+910000000000" },
    isBootstrapped: true,
  };
  return {
    currentIdentityEpoch: () => 0,
    useAuthStore: Object.assign((select: (s: typeof authState) => unknown) => select(authState), {
      getState: () => authState,
      subscribe: () => () => {},
    }),
    selectIsAuthenticated: (s: { user: unknown }) => !!s.user,
  };
});
vi.mock("@/features/addresses", () => {
  const address = {
    id: "addr_cross",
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
    pendingCashAttempt: () => null,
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
      reverifyPendingGatewayReturn: fixture.reverify,
      loadPendingGatewayResult: fixture.loadPendingGatewayResult,
      clearPendingGatewayResult: fixture.clearPendingGatewayResult,
      persistPendingGatewayResult: fixture.persistPendingGatewayResult,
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
import {
  usePaymentStore,
  persistPaymentReconciliation,
  computeBasketHash,
} from "@/features/payments/state/paymentStore";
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

const verified = () => ({
  success: true as const,
  data: { verified: true, confirmedOrderId: "ord_internal_cross", paymentId: "pay_cross" },
});

const pendingProof = () => ({
  orderId: "order_rzp_cross",
  paymentId: "pay_cross",
  signature: "sig_cross",
  method: "online" as const,
  internalOrderId: "ord_internal_cross",
  // The basket the payment was taken for (a quantity edit since then) — the
  // live basket deliberately differs, so adoption takes the "new basket" arm.
  basketHash: computeBasketHash([{ ...fixture.lines[0], quantity: 2 }], null),
  createdAt: Date.now(),
});

let containerA: HTMLDivElement;
let containerB: HTMLDivElement;
let rootA: Root;
let rootB: Root;

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  usePaymentStore.getState().reset();
  useCheckoutStore.getState().reset();
  fixture.cart.calculateTotals.mockReset().mockResolvedValue(totals(199, 199));
  fixture.cart.validateCart.mockReset().mockResolvedValue({
    success: true,
    data: { valid: true, issues: [] },
  });
  fixture.cart.clear.mockReset().mockResolvedValue({ success: true });
  fixture.finalizePaidOrder.mockReset().mockResolvedValue({
    success: true,
    data: { id: PAID_ORDER_ID },
  });
  fixture.verifyPayment.mockReset();
  fixture.reverify.mockReset();
  fixture.loadPendingGatewayResult.mockReset().mockReturnValue(pendingProof());
  fixture.clearPendingGatewayResult.mockReset();
  fixture.persistPendingGatewayResult.mockReset();
  fixture.navigate.mockReset();
  fixture.toast.success.mockReset();
  fixture.toast.info.mockReset();
  fixture.toast.error.mockReset();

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

  // A reconciliation record for the SAME gateway proof both tabs read.
  const proof = pendingProof();
  persistPaymentReconciliation(UID, {
    internalOrderId: proof.internalOrderId,
    gatewayOrderId: proof.orderId,
    reason: "PAYMENT_SYNC_PENDING",
    basketHash: proof.basketHash,
    paymentId: proof.paymentId,
  });

  containerA = document.createElement("div");
  containerB = document.createElement("div");
  document.body.append(containerA, containerB);
  rootA = createRoot(containerA);
  rootB = createRoot(containerB);
});

afterEach(async () => {
  await act(async () => rootA.unmount());
  await act(async () => rootB.unmount());
  containerA.remove();
  containerB.remove();
  vi.restoreAllMocks();
});

async function mount(root: Root) {
  await act(async () => root.render(<CheckoutPage />));
  await act(async () => {});
}

describe("checkout cross-tab verify claim", () => {
  it("verifies+finalizes once and the losing tab adopts the result", async () => {
    let resolveVerify!: (value: ReturnType<typeof verified>) => void;
    const verifyGate = new Promise<ReturnType<typeof verified>>((resolve) => {
      resolveVerify = resolve;
    });
    fixture.reverify.mockReturnValue(verifyGate);

    // Tab A takes the claim and starts the server verify (still pending).
    await mount(rootA);
    expect(fixture.reverify).toHaveBeenCalledTimes(1);

    // Tab B sees the same proof, loses the claim and waits instead of posting.
    await mount(rootB);
    expect(fixture.reverify).toHaveBeenCalledTimes(1);

    // Tab A's verify and finalize complete; tab B adopts the published id.
    await act(async () => {
      resolveVerify(verified());
      await new Promise((resolve) => setTimeout(resolve, 400));
    });

    expect(fixture.reverify).toHaveBeenCalledTimes(1);
    expect(fixture.verifyPayment).not.toHaveBeenCalled();
    expect(fixture.finalizePaidOrder).toHaveBeenCalledTimes(1);
    // Both tabs settle on the receipt, neither is left re-verifying.
    expect(containerA.textContent).toContain(PAID_ORDER_ID);
    expect(containerB.textContent).toContain(PAID_ORDER_ID);
    expect(containerA.textContent).toContain("kept unchanged");
    expect(containerB.textContent).toContain("kept unchanged");
  });
});
