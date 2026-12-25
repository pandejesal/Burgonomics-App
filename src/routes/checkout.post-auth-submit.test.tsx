/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => {
  const authListeners = new Set<(state: unknown, prevState: unknown) => void>();
  const authState: {
    user: { id: string; name: string; phone: string } | null;
    isBootstrapped: boolean;
  } = {
    user: null,
    isBootstrapped: true,
  };

  const cartListeners = new Set<() => void>();
  const cartState = {
    lines: [
      {
        lineId: "l1",
        productId: "burger_1",
        storeId: "str_m4",
        name: "Test Burger",
        quantity: 1,
        unitPrice: 249,
        modifiers: [],
        availability: "available" as const,
      },
    ],
    promo: null as { code: string; discount: number } | null,
    priceLockExpiresAt: null as number | null,
  };

  return {
    authListeners,
    authState,
    cartListeners,
    cartState,
    quickAuthProps: null as null | { isOpen: boolean; onClose: () => void; onSuccess: () => void },
    calculateTotals: vi.fn(),
    validateCart: vi.fn(),
    validateAndRefreshPriceLock: vi.fn(),
    createPaymentOrder: vi.fn(),
    createOnlineDraft: vi.fn(),
    openCheckout: vi.fn(),
    navigate: vi.fn(),
    toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
  };
});

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), fixture.toast),
}));
vi.mock("@/shared/components/feedback/AppToaster", () => ({
  toast: fixture.toast,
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

vi.mock("@/features/cart", () => {
  const useCartStore = Object.assign(
    (select: (s: typeof fixture.cartState) => unknown) => {
      const [, setTick] = React.useState(0);
      React.useEffect(() => {
        const listener = () => setTick((t) => t + 1);
        fixture.cartListeners.add(listener);
        return () => {
          fixture.cartListeners.delete(listener);
        };
      }, []);
      return select(fixture.cartState);
    },
    { getState: () => fixture.cartState },
  );
  return {
    cartRepository: {
      calculateTotals: fixture.calculateTotals,
      validateCart: fixture.validateCart,
      validateAndRefreshPriceLock: fixture.validateAndRefreshPriceLock,
      clear: vi.fn(async () => ({ success: true })),
    },
    useCartStore,
    selectItemCount: (s: { lines: Array<{ quantity: number }> }) =>
      s.lines.reduce((sum, l) => sum + l.quantity, 0),
    PromoInput: () => null,
  };
});

vi.mock("@/features/cart/repositories/CartRepository", () => ({
  cartRepository: {
    calculateTotals: fixture.calculateTotals,
    validateCart: fixture.validateCart,
    validateAndRefreshPriceLock: fixture.validateAndRefreshPriceLock,
    clear: vi.fn(async () => ({ success: true })),
  },
}));

vi.mock("@/features/cart/state/cartStore", () => ({
  useCartStore: Object.assign(
    (select: (s: typeof fixture.cartState) => unknown) => select(fixture.cartState),
    { getState: () => fixture.cartState },
  ),
}));

vi.mock("@/features/checkout/services/checkoutQuote", () => ({
  quoteCheckoutFees: vi.fn(async () => ({ status: "loading" })),
}));

vi.mock("@/features/checkout", async () => {
  const actual = await vi.importActual<typeof import("@/features/checkout")>("@/features/checkout");
  return {
    ...actual,
    AddressSelector: () => null,
    PaymentMethodSelector: () => null,
    ReviewItemsList: () => null,
  };
});

vi.mock("@/features/checkout/components/QuickAuthSheet", () => ({
  QuickAuthSheet: (props: { isOpen: boolean; onClose: () => void; onSuccess: () => void }) => {
    fixture.quickAuthProps = props;
    return props.isOpen ? <div data-testid="quick-auth-sheet" /> : null;
  },
}));

vi.mock("@/features/auth/state/authStore", () => {
  const useAuthStore = Object.assign(
    (select: (s: typeof fixture.authState) => unknown) => {
      const [, setTick] = React.useState(0);
      React.useEffect(() => {
        const listener = () => setTick((t) => t + 1);
        fixture.authListeners.add(listener);
        return () => {
          fixture.authListeners.delete(listener);
        };
      }, []);
      return select(fixture.authState);
    },
    {
      getState: () => fixture.authState,
      subscribe: (listener: (state: unknown, prevState: unknown) => void) => {
        fixture.authListeners.add(listener);
        return () => fixture.authListeners.delete(listener);
      },
    },
  );
  return {
    currentIdentityEpoch: () => 0,
    useAuthStore,
    selectIsAuthenticated: (s: { user: unknown }) => !!s.user,
  };
});

vi.mock("@/features/addresses", () => {
  const address = {
    id: "addr_m4",
    label: "home",
    line1: "1 Test Street",
    city: "Surat",
    pincode: "395007",
    lat: 21.15,
    lng: 72.77,
  };
  return {
    addressRepository: {
      hydrate: vi.fn(async () => ({ success: true, data: [address] })),
    },
    useAddressStore: Object.assign(
      (select: (s: unknown) => unknown) =>
        select({ addresses: [address], selectedId: address.id, select: vi.fn() }),
      { getState: () => ({ addresses: [address], selectedId: address.id }) },
    ),
    selectAddresses: () => [address],
    selectSelectedAddress: () => address,
  };
});

vi.mock("@/features/orders", () => ({
  orderRepository: {
    pendingCashAttempt: () => null,
    createOnlineDraft: fixture.createOnlineDraft,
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
    razorpayAdapter: {
      initialize: vi.fn(async () => {}),
      openCheckout: fixture.openCheckout,
    },
  };
});

vi.mock("@/features/payments/components/PaymentRecoveryPanel", () => ({
  PaymentRecoveryPanel: () => null,
}));

import { useStoreSelection } from "@/features/stores/state/storeStore";
import { useCheckoutStore } from "@/features/checkout";
import { usePaymentStore } from "@/features/payments/state/paymentStore";
import type { Store } from "@/features/stores/models/Store";
import { Route as CheckoutRoute } from "./checkout";

const CheckoutPage = (CheckoutRoute as unknown as { options: { component: React.ComponentType } })
  .options.component;

const store: Store = {
  id: "str_m4",
  name: "Vesu Outlet",
  address: "1 Main Road, Vesu",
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

const READY_QUOTE = {
  status: "ready" as const,
  orderType: "delivery" as const,
  packagingFee: 20,
  deliveryFee: 30,
  deliveryQuoteId: "q_m4",
  provider: "borzo",
  expiresAt: Date.now() + 3_600_000,
  storeId: "str_m4",
  branchId: null,
};

let container: HTMLDivElement;
let root: Root;

function notifyAuth() {
  for (const listener of fixture.authListeners) listener(fixture.authState, fixture.authState);
}

function notifyCart() {
  for (const listener of fixture.cartListeners) listener();
}

function payButton(): HTMLButtonElement {
  const buttons = Array.from(container.querySelectorAll("button"));
  const btn = buttons.find((b) =>
    /Sign in to continue|Place Order|Continue to Pay|^Pay\b/i.test((b.textContent ?? "").trim()),
  );
  if (!btn) throw new Error("Pay button not found");
  return btn;
}

async function mountGuestCheckout() {
  await act(async () => root.render(<CheckoutPage />));
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function openAndSucceedQuickAuth() {
  await act(async () => {
    payButton().click();
  });
  expect(fixture.quickAuthProps?.isOpen).toBe(true);

  // QuickAuthSheet authenticates the user, then calls onSuccess() followed by onClose(),
  // while the delivery quote is still loading.
  await act(async () => {
    fixture.authState.user = { id: "cust_m4", name: "Test Customer", phone: "+910000000000" };
    useCheckoutStore.setState({ checkoutFees: { status: "loading" } });
    notifyAuth();
    fixture.quickAuthProps?.onSuccess();
    fixture.quickAuthProps?.onClose();
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  fixture.authState.user = null;
  fixture.cartState.lines = [
    {
      lineId: "l1",
      productId: "burger_1",
      storeId: "str_m4",
      name: "Test Burger",
      quantity: 1,
      unitPrice: 249,
      modifiers: [],
      availability: "available",
    },
  ];
  fixture.cartState.promo = null;
  fixture.quickAuthProps = null;
  fixture.validateAndRefreshPriceLock.mockResolvedValue({
    success: true,
    data: { revalidated: true, messages: [] },
  });
  fixture.calculateTotals.mockResolvedValue({
    success: true,
    data: {
      subtotal: 249,
      taxes: 12.45,
      packingFee: 20,
      deliveryFee: 30,
      promoDiscount: 0,
      loyaltyDiscount: 0,
      grandTotal: 311.45,
    },
  });
  fixture.validateCart.mockResolvedValue({
    success: true,
    data: { valid: true, issues: [] },
  });
  fixture.createOnlineDraft.mockResolvedValue({
    success: true,
    data: { id: "ord_m4" },
  });
  fixture.createPaymentOrder.mockResolvedValue({
    success: true,
    data: { id: "rzp_order_m4", amount: 31145, currency: "INR", keyId: "rzp_test_123" },
  });

  usePaymentStore.getState().reset();
  usePaymentStore.getState().setMethod("upi");
  useCheckoutStore.getState().reset();
  useStoreSelection.setState({
    activeStore: store,
    fulfillment: "delivery",
    fulfillmentStatus: "selected",
    isHydrated: true,
  });

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("M4 — pendingPostAuthSubmit waits for payable quote instead of 300ms timer", () => {
  it("does NOT fire after 300ms while quote is loading, then submits once when payEnabled turns true", async () => {
    await mountGuestCheckout();
    await openAndSucceedQuickAuth();

    // Advance well past the legacy 300ms timer while quote is still loading.
    await act(async () => {
      vi.advanceTimersByTime(1000);
      await Promise.resolve();
    });
    expect(fixture.validateCart).not.toHaveBeenCalled();
    expect(fixture.createPaymentOrder).not.toHaveBeenCalled();
    expect(fixture.createPaymentOrder).not.toHaveBeenCalled();

    // Now the authenticated delivery quote becomes ready (payEnabled: true).
    await act(async () => {
      useCheckoutStore.setState({ checkoutFees: READY_QUOTE });
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(fixture.validateCart).toHaveBeenCalledTimes(1);
    expect(fixture.createPaymentOrder).toHaveBeenCalledTimes(1);

    // Subsequent quote updates do not fire a duplicate submission.
    await act(async () => {
      useCheckoutStore.setState({ checkoutFees: { ...READY_QUOTE, deliveryQuoteId: "q_m4_2" } });
      await Promise.resolve();
    });
    expect(fixture.validateCart).toHaveBeenCalledTimes(1);
  });

  it("clears pendingPostAuthSubmit on quote error so a later ready quote never fires unexpectedly", async () => {
    await mountGuestCheckout();
    await openAndSucceedQuickAuth();

    await act(async () => {
      useCheckoutStore.setState({
        checkoutFees: { status: "error", code: "QUOTE_UNAVAILABLE" },
      });
      await Promise.resolve();
    });
    expect(fixture.validateCart).not.toHaveBeenCalled();

    // Even if a ready quote arrives afterwards, it must not auto-submit.
    await act(async () => {
      useCheckoutStore.setState({ checkoutFees: READY_QUOTE });
      await Promise.resolve();
    });
    expect(fixture.validateCart).not.toHaveBeenCalled();
    expect(fixture.createPaymentOrder).not.toHaveBeenCalled();
  });

  it("clears pendingPostAuthSubmit on unserviceable address", async () => {
    await mountGuestCheckout();
    await openAndSucceedQuickAuth();

    await act(async () => {
      useCheckoutStore.setState({
        checkoutFees: {
          status: "unserviceable",
          packagingFee: 20,
          reason: "OUT_OF_RANGE",
          message: "Delivery is unavailable for this address.",
        },
      });
      await Promise.resolve();
    });
    expect(fixture.validateCart).not.toHaveBeenCalled();

    await act(async () => {
      useCheckoutStore.setState({ checkoutFees: READY_QUOTE });
      await Promise.resolve();
    });
    expect(fixture.validateCart).not.toHaveBeenCalled();
  });

  it("clears pendingPostAuthSubmit when the cart changes before the quote becomes payable", async () => {
    await mountGuestCheckout();
    await openAndSucceedQuickAuth();

    // Edit cart quantity while quote is loading.
    await act(async () => {
      fixture.cartState.lines = [{ ...fixture.cartState.lines[0], quantity: 2 }];
      notifyCart();
      await Promise.resolve();
    });

    await act(async () => {
      useCheckoutStore.setState({ checkoutFees: READY_QUOTE });
      await Promise.resolve();
    });
    expect(fixture.validateCart).not.toHaveBeenCalled();
    expect(fixture.createPaymentOrder).not.toHaveBeenCalled();
  });

  it("clears pendingPostAuthSubmit on auth cancellation (onClose without onSuccess)", async () => {
    await mountGuestCheckout();

    await act(async () => {
      payButton().click();
    });
    expect(fixture.quickAuthProps?.isOpen).toBe(true);

    // User closes sheet without verifying.
    await act(async () => {
      fixture.quickAuthProps?.onClose();
      await Promise.resolve();
    });

    // Even if auth and ready quote happen later via another flow, no stale auto-submit fires.
    await act(async () => {
      fixture.authState.user = { id: "cust_m4", name: "Test Customer", phone: "+910000000000" };
      notifyAuth();
      useCheckoutStore.setState({ checkoutFees: READY_QUOTE });
      await Promise.resolve();
    });
    expect(fixture.validateCart).not.toHaveBeenCalled();
  });
});
