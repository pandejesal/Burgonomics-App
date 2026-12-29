/**
 * Unit/synthetic scenario — NOT runtime evidence: this suite mounts the real
 * checkout route with faked repositories inside jsdom.
 *
 * REGRESSION (audit 2026-12-01 §2): the mount-time price gate ran even when the
 * basket was empty. `cartRepository.validateAndRefreshPriceLock()` answers
 * `{revalidated: false}` for an empty cart, which the gate recorded as a FAILED
 * re-check. The empty-basket early return hid the alert, but lines populating
 * afterwards (a store update without a remount) left the bill blocked behind a
 * "Retry" the customer never needed. The cart route already skips verification
 * for an empty basket (cart.tsx); checkout must do the same.
 */
/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const cartDouble = vi.hoisted(() => ({
  cartState: {
    lines: [] as Array<Record<string, unknown>>,
    promo: null as unknown,
    priceLockExpiresAt: null as number | null,
  },
  listeners: new Set<() => void>(),
}));

function emitCartChange() {
  for (const listener of cartDouble.listeners) listener();
}

const fixture = vi.hoisted(() => {
  const store = {
    id: "store-A",
    name: "Surat Vesu",
    address: "1 Main Road",
    city: "Surat",
    area: "Vesu",
    lat: 21.15,
    lng: 72.77,
    phone: "+919876543210",
    imageUrl: null,
    hours: null,
    isOpen: true,
    isBusy: false,
    isRecentlyOpened: false,
    supports: { delivery: true, takeaway: true, dineIn: true },
    etaMinutes: 25,
    pickupEtaMinutes: 15,
    pricing: {},
  };
  const selection = { activeStore: store, fulfillment: "delivery" as const };
  return {
    store,
    selection,
    cart: {
      calculateTotals: vi.fn(),
      validateCart: vi.fn(),
      validateAndRefreshPriceLock: vi.fn(),
      clear: vi.fn(async () => ({ success: true })),
    },
    createOrder: vi.fn(),
    createPaymentOrder: vi.fn(),
    navigate: vi.fn(),
    toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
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
// The cart store half needs a real subscription so a line arriving after mount
// re-renders the route without remounting it (the regression window).
vi.mock("@/features/cart", async () => {
  const React = await vi.importActual<typeof import("react")>("react");
  const state = cartDouble.cartState;
  const subscribe = (listener: () => void) => {
    cartDouble.listeners.add(listener);
    return () => {
      cartDouble.listeners.delete(listener);
    };
  };
  const useCartStore = <T,>(select: (s: typeof state) => T): T =>
    React.useSyncExternalStore(
      subscribe,
      () => select(state),
      () => select(state),
    );
  return {
    cartRepository: fixture.cart,
    useCartStore: Object.assign(useCartStore, { getState: () => state }),
    selectItemCount: (s: { lines: unknown[] }) => s.lines.length,
    PromoInput: () => null,
  };
});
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
vi.mock("@/features/stores/state/storeStore", () => ({
  useStoreSelection: Object.assign(
    (
      select: (s: {
        activeStore: typeof fixture.selection.activeStore;
        fulfillment: typeof fixture.selection.fulfillment;
      }) => unknown,
    ) => select(fixture.selection),
    { getState: () => fixture.selection },
  ),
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
}));
vi.mock("@/features/auth/state/authStore", () => {
  const authState = {
    user: { id: "cust_empty", name: "Test Customer", phone: "+910000000000" },
    isBootstrapped: true,
  };
  return {
    useAuthStore: Object.assign((select: (s: typeof authState) => unknown) => select(authState), {
      getState: () => authState,
      subscribe: () => () => {},
    }),
    selectIsAuthenticated: (s: { user: unknown }) => !!s.user,
  };
});
vi.mock("@/features/addresses", () => {
  const address = {
    id: "addr_empty",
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
vi.mock("@/features/orders", () => ({
  orderRepository: {
    pendingCashAttempt: () => null,
    createOnlineDraft: fixture.createOrder,
    finalizePaidOrder: vi.fn(),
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
      verifyPayment: vi.fn(),
      validateForPayment: vi.fn(async () => ({ success: true, data: { valid: true, issues: [] } })),
      cancelPayment: vi.fn(async () => ({ success: true })),
    },
    razorpayAdapter: { initialize: vi.fn(async () => {}), openCheckout: vi.fn() },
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

const TOTALS_500 = {
  success: true as const,
  data: {
    subtotal: 500,
    taxes: 0,
    packingFee: 0,
    deliveryFee: 0,
    promoDiscount: 0,
    loyaltyDiscount: 0,
    grandTotal: 500,
  },
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  cartDouble.listeners.clear();
  cartDouble.cartState.lines = [];
  cartDouble.cartState.promo = null;
  cartDouble.cartState.priceLockExpiresAt = null;
  fixture.cart.calculateTotals.mockReset();
  fixture.cart.validateCart.mockReset();
  fixture.cart.validateAndRefreshPriceLock.mockReset();
  fixture.cart.calculateTotals.mockResolvedValue(TOTALS_500);
  fixture.cart.validateCart.mockResolvedValue({ success: true, data: { valid: true, issues: [] } });
  // Same answer the real repository gives for an empty basket: not a failure,
  // and definitely not "verified" — hence the mount guard under test.
  fixture.cart.validateAndRefreshPriceLock.mockResolvedValue({
    success: true,
    data: { revalidated: false, messages: [] },
  });
  fixture.createOrder.mockResolvedValue({ success: true, data: { id: "ord_empty" } });
  fixture.selection.activeStore = fixture.store;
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
    },
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

function stickyBar(): string {
  const label = Array.from(container.querySelectorAll("p")).find(
    (node) => node.textContent?.trim() === "To Pay",
  );
  return label?.parentElement?.textContent ?? "";
}

describe("checkout mount-time price gate — empty basket", () => {
  it("[synthetic] does not verify or block on an empty basket, then bills arriving lines without a retry", async () => {
    await act(async () => root.render(<CheckoutPage />));
    await act(async () => {});

    // Empty state, and no failed re-check was manufactured from an empty cart.
    expect(container.textContent).toContain("Your cart is empty");
    expect(fixture.cart.validateAndRefreshPriceLock).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).not.toContain("Couldn't re-check today's prices");

    // A line arrives without a remount (store update). For a non-empty basket the
    // real repository returns revalidated: true after refreshing live prices.
    fixture.cart.validateAndRefreshPriceLock.mockResolvedValue({
      success: true,
      data: { revalidated: true, messages: [] },
    });
    await act(async () => {
      cartDouble.cartState.lines = [
        {
          lineId: "l1",
          productId: "p1",
          storeId: "store-A",
          name: "Test Burger",
          unitPrice: 500,
          quantity: 1,
          modifiers: [],
          availability: "available",
        },
      ];
      emitCartChange();
    });
    // The arriving line goes through the live price re-check and then bills —
    // give its async validateAndRefreshPriceLock().then chain room to settle.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    // The bill computes after re-check: no re-check alert, no Retry needed.
    expect(fixture.cart.calculateTotals).toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(stickyBar()).toContain("500.00");
    expect(container.textContent).not.toContain("Couldn't re-check today's prices");
    expect(container.textContent).not.toContain("Re-checking live menu prices");
  });
});
