/**
 * /checkout navigation regression: a durable finalized paid-basket marker
 * (order id + basket hash) must keep blocking PAY while the cart still
 * holds the paid basket, and release once the cart is cleared/changed.
 */
/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const UID = "cust_reset";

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
    fulfillment: "delivery" as "delivery" | "takeaway" | "dinein",
    cart: {
      calculateTotals: vi.fn(),
      validateCart: vi.fn(),
      clear: vi.fn(async () => ({ success: true })),
    },
    createOrder: vi.fn(),
    finalizePaidOrder: vi.fn(),
    createPaymentOrder: vi.fn(),
    verifyPayment: vi.fn(),
    initializeRazorpay: vi.fn(async () => {}),
    openCheckout: vi.fn(),
    navigate: vi.fn(),
    toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
    refreshLoyalty: vi.fn(async () => {}),
  };
});

vi.mock("sonner", () => ({
  toast: { success: fixture.toast.success, error: fixture.toast.error, info: fixture.toast.info },
}));
vi.mock("@/shared/components/feedback/AppToaster", () => ({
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
      if (mode === "dinein") return false;
      return false;
    },
  };
});
vi.mock("@/features/auth/state/authStore", () => {
  const authState = {
    user: { id: "cust_reset", name: "Test Customer", phone: "+910000000000" },
    isBootstrapped: true,
  };
  return {
    useAuthStore: Object.assign((select: (s: typeof authState) => unknown) => select(authState), {
      getState: () => authState,
    }),
    selectIsAuthenticated: (s: { user: unknown }) => !!s.user,
  };
});
vi.mock("@/features/addresses", () => {
  const address = {
    id: "addr_reset",
    label: "home",
    line1: "1 Test Street",
    city: "Surat",
    pincode: "395007",
    lat: 21.15,
    lng: 72.77,
  };
  return {
    useAddressStore: (select: (s: unknown) => unknown) =>
      select({ items: [address], selectedId: address.id, select: vi.fn() }),
    selectAddresses: () => [address],
    selectSelectedAddress: () => address,
  };
});
vi.mock("@/features/loyalty/state/loyaltyStore", () => ({
  useLoyaltyStore: Object.assign(
    (select: (s: { balance: number }) => unknown) => select({ balance: 100 }),
    { getState: () => ({ balance: 100, refreshFromServer: fixture.refreshLoyalty }) },
  ),
}));
vi.mock("@/features/orders", () => ({
  orderRepository: {
    pendingCashAttempt: () => null,
    createOnlineDraft: fixture.createOrder,
    createCashOrder: fixture.createOrder,
    finalizePaidOrder: fixture.finalizePaidOrder,
    markPaymentFailed: vi.fn(async () => ({ success: true })),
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
import {
  usePaymentStore,
  persistPaymentReconciliation,
  loadPaymentReconciliation,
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
    promoDiscount: Math.max(0, subtotal - grandTotal),
    loyaltyDiscount: 0,
    grandTotal,
  },
});

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  fixture.cart.calculateTotals.mockReset();
  fixture.createOrder.mockReset();
  fixture.createPaymentOrder.mockReset();
  fixture.cart.calculateTotals.mockResolvedValue(totals(500, 500));
  fixture.cart.validateCart.mockResolvedValue({ success: true, data: { valid: true, issues: [] } });
  usePaymentStore.getState().reset();
  useCheckoutStore.getState().reset();
  fixture.fulfillment = "delivery";
  useCheckoutStore.setState({
    checkoutFees: {
      status: "ready",
      orderType: "delivery",
      packagingFee: 0,
      deliveryFee: 0,
      deliveryQuoteId: "q_test",
      provider: "test",
      expiresAt: Date.now() + 3_600_000,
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
  await act(async () => {});
  await act(async () => {});
}

function payButton(): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll("button")).find((b) =>
    /pay|place order|choose fulfillment|under review/i.test(b.textContent ?? ""),
  );
  expect(button).toBeDefined();
  return button as HTMLButtonElement;
}

function seedMarker(basketHash: string) {
  persistPaymentReconciliation(UID, {
    internalOrderId: "ord_paid",
    gatewayOrderId: "order_rzp_1",
    reason: "PAYMENT_SYNC_PENDING",
    basketHash,
    finalizedOrderId: "ord_paid",
  });
}

describe("checkout honours the finalized paid-basket marker", () => {
  it("blocks paying the same basket still in the cart", async () => {
    seedMarker(computeBasketHash(fixture.cartState.lines, null));
    await mount();

    const pay = payButton();
    expect(pay.getAttribute("aria-disabled")).toBe("true");
    expect(pay.textContent).toContain("Payment under review");
    expect(pay.title).toContain("do not pay again");

    await act(async () => {
      pay.click();
    });
    await act(async () => {});
    expect(fixture.createPaymentOrder).not.toHaveBeenCalled();
    expect(fixture.createOrder).not.toHaveBeenCalled();
    expect(loadPaymentReconciliation(UID)?.finalizedOrderId).toBe("ord_paid");
  });

  it("blocks PAY after an unknown gateway dismissal (non-finalized record)", async () => {
    // Exact shape the payment route persists on a Razorpay modal dismissal
    // with no success callback seen: internal + gateway ids, sync-pending
    // reason, basket hash, NO finalized order. /checkout re-entry must
    // keep blocking (releaseStalePaidBasketGuard only releases finalized
    // markers), so the same cart cannot start a second gateway order.
    persistPaymentReconciliation(UID, {
      internalOrderId: "ord_unknown_1",
      gatewayOrderId: "order_rzp_unknown",
      reason: "PAYMENT_SYNC_PENDING",
      basketHash: computeBasketHash(fixture.cartState.lines, null),
    });
    await mount();

    const pay = payButton();
    expect(pay.getAttribute("aria-disabled")).toBe("true");
    expect(pay.textContent).toContain("Payment under review");

    await act(async () => {
      pay.click();
    });
    await act(async () => {});
    expect(fixture.createPaymentOrder).not.toHaveBeenCalled();
    expect(fixture.createOrder).not.toHaveBeenCalled();
    // Record survives the checkout visit untouched.
    expect(loadPaymentReconciliation(UID)?.internalOrderId).toBe("ord_unknown_1");
    expect(loadPaymentReconciliation(UID)?.finalizedOrderId).toBeNull();
  });

  it("releases the marker when the cart holds a different basket", async () => {
    seedMarker(computeBasketHash([{ ...fixture.lines[0], quantity: 2 }], null));
    await mount();

    expect(loadPaymentReconciliation(UID)).toBeNull();
    const pay = payButton();
    expect(pay.getAttribute("aria-disabled")).not.toBe("true");
    expect(pay.textContent).not.toContain("Payment under review");
  });
});
