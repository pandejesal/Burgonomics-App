/**
 * Checkout pay CTA — blocked-but-perceivable contract.
 *
 * When ordering is gated (here: the outlet's kitchen is closed) the sticky
 * pay CTA must stay in the tab order with `aria-disabled` and announce the
 * block reason through `aria-describedby`, instead of a native `disabled`
 * button whose `title`-only reason keyboard and touch AT cannot reach.
 * Clicking while blocked is a no-op: no validation, no order, no gateway.
 *
 * Harness mirrors checkout.fulfillment.test.tsx (same real route, same faked
 * repositories); only the kitchen is closed so the CTA blocks on the kitchen
 * reason with everything else healthy.
 */
/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => {
  const lines = [
    {
      lineId: "l1",
      productId: "burger_1",
      name: "Test Burger",
      quantity: 1,
      unitPrice: 249,
      notes: undefined as string | undefined,
      customizations: undefined as
        | Array<{
            groupId: string;
            groupName: string;
            optionId: string;
            name: string;
            price: number;
          }>
        | undefined,
    },
  ];
  const cartState = { lines, promo: null, priceLockExpiresAt: null };
  return {
    lines,
    cartState,
    cart: {
      calculateTotals: vi.fn(),
      validateCart: vi.fn(),
      prepareCheckout: vi.fn(async () => ({
        success: true,
        data: { checkoutToken: "checkout_token_ui" },
      })),
      clear: vi.fn(async () => ({ success: true })),
    },
    createOrder: vi.fn(),
    postCash: vi.fn(),
    finalizePaidOrder: vi.fn(),
    createPaymentOrder: vi.fn(),
    gatewayCreate: vi.fn(),
    paymentRepository: {} as any,
    verifyPayment: vi.fn(),
    initializeRazorpay: vi.fn(async () => {}),
    openCheckout: vi.fn(),
    navigate: vi.fn(),
    toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
    setFulfillmentSpy: vi.fn(),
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
  // Closed outlet: the CTA blocks on the kitchen reason below.
  useKitchenHours: () => ({
    isOpen: false,
    isClosed: true,
    closedByStaff: false,
    openLabel: "11:00 AM",
    hoursInvalid: false,
    hoursUnconfigured: false,
  }),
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
    PaymentMethodSelector: ({ cashDisabledReason }: { cashDisabledReason?: string | null }) => (
      <div data-testid="cash-availability">{cashDisabledReason ?? "cash available"}</div>
    ),
    ReviewItemsList: () => null,
  };
});
vi.mock("@/features/checkout/components/QuickAuthSheet", () => ({ QuickAuthSheet: () => null }));
const authEpoch = 0;
vi.mock("@/features/auth/state/authStore", () => {
  const authState = {
    user: { id: "cust_cta", name: "Test Customer", phone: "+910000000000" },
    isBootstrapped: true,
  };
  return {
    currentIdentityEpoch: () => authEpoch,
    useAuthStore: Object.assign((select: (s: typeof authState) => unknown) => select(authState), {
      getState: () => authState,
      subscribe: () => () => {},
    }),
    selectIsAuthenticated: (s: { user: unknown }) => !!s.user,
  };
});
vi.mock("@/features/addresses", () => {
  const address = {
    id: "addr_cta",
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
vi.mock("@/features/cart/repositories/CartRepository", () => ({ cartRepository: fixture.cart }));
vi.mock("@/features/cart/state/cartStore", () => ({
  useCartStore: Object.assign(
    (select: (s: typeof fixture.cartState) => unknown) => select(fixture.cartState),
    { getState: () => fixture.cartState },
  ),
}));
vi.mock("@/core/network/httpClient", () => ({ httpClient: { post: fixture.postCash } }));
vi.mock("@/features/auth/utils/scopedPersistence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/auth/utils/scopedPersistence")>()),
  currentScopedUid: () => "cust_cta",
}));
vi.mock("@/features/orders/services/ordersService", () => ({
  ordersService: {
    getOrder: async (id: string) => ({
      success: true,
      data: {
        id,
        status: { code: "PLACED", kind: "upcoming", terminal: false },
      },
    }),
  },
}));
vi.mock("@/features/orders", async () => {
  const { OrderRepository } = await import("@/features/orders/repositories/OrderRepository");
  return {
    orderRepository: Object.assign(new OrderRepository(), {
      createOnlineDraft: fixture.createOrder,
      finalizePaidOrder: fixture.finalizePaidOrder,
      markPaymentFailed: vi.fn(async () => ({ success: true })),
    }),
  };
});
vi.mock("@/features/payments", async () => {
  const { usePaymentStore } = await vi.importActual<
    typeof import("@/features/payments/state/paymentStore")
  >("@/features/payments/state/paymentStore");
  const paymentRepository = {
    createPaymentOrder: fixture.createPaymentOrder,
    verifyPayment: fixture.verifyPayment,
    validateForPayment: vi.fn(async () => ({ success: true, data: { valid: true, issues: [] } })),
    cancelPayment: vi.fn(async () => ({ success: true })),
  };
  fixture.paymentRepository = paymentRepository;
  return {
    usePaymentStore,
    paymentRepository,
    razorpayAdapter: {
      initialize: fixture.initializeRazorpay,
      openCheckout: fixture.openCheckout,
    },
  };
});
vi.mock("@/features/payments/components/PaymentRecoveryPanel", () => ({
  PaymentRecoveryPanel: () => null,
}));

import type { Fulfillment, Store } from "@/features/stores/models/Store";
import { useStoreSelection } from "@/features/stores/state/storeStore";
import type { CheckoutFeesState } from "@/features/checkout/state/checkoutFeesTypes";
vi.mock("@/features/checkout/services/checkoutQuote", () => ({
  quoteCheckoutFees: vi.fn(async () => ({ status: "ready" })),
}));
import { useCheckoutStore } from "@/features/checkout";
import { usePaymentStore } from "@/features/payments/state/paymentStore";
import { Route as CheckoutRoute } from "./checkout";
import { kitchenClosedMessage } from "@/core/constants/operatingHours";

const CheckoutPage = (CheckoutRoute as unknown as { options: { component: React.ComponentType } })
  .options.component;

const store: Store = {
  id: "str_cta",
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

function seedSelection(fulfillment: Fulfillment | null, activeStore: Store | null) {
  useStoreSelection.setState({
    activeStore,
    fulfillment,
    fulfillmentStatus: fulfillment ? "selected" : "none",
    isHydrated: true,
  });
}

/**
 * R8/D3: PAY is gated on a quote for the SELECTED fulfillment. The checkout
 * re-quotes on mount through the mocked service, so the ready quote is
 * (re-)seeded after mount, mirroring checkout.fulfillment.test.tsx.
 */
function seedReadyTakeawayQuote() {
  useCheckoutStore.setState({
    checkoutFees: {
      status: "ready",
      orderType: "takeaway",
      packagingFee: 0,
      deliveryFee: 0,
      provider: null,
      deliveryQuoteId: null,
      expiresAt: Date.now() + 3_600_000,
      cashOnDelivery: { enabled: true, maxOrderValuePaise: null },
    } satisfies CheckoutFeesState,
  });
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  fixture.lines[0].notes = undefined;
  fixture.cartState.lines = fixture.lines;
  fixture.cart.calculateTotals.mockReset();
  fixture.cart.validateCart.mockReset();
  fixture.createOrder.mockReset();
  fixture.postCash.mockReset();
  fixture.finalizePaidOrder.mockReset();
  fixture.createPaymentOrder.mockReset();
  fixture.paymentRepository.createPaymentOrder = fixture.createPaymentOrder;
  fixture.gatewayCreate.mockReset();
  fixture.verifyPayment.mockReset();
  fixture.openCheckout.mockReset();
  fixture.initializeRazorpay.mockReset();
  fixture.cart.clear.mockClear();
  fixture.cart.calculateTotals.mockResolvedValue(totals(500, 500));
  fixture.cart.validateCart.mockResolvedValue({ success: true, data: { valid: true, issues: [] } });
  fixture.createOrder.mockResolvedValue({ success: true, data: { id: "ord_cta" } });
  usePaymentStore.getState().reset();
  useCheckoutStore.getState().reset();
  seedSelection("takeaway", store);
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
}

function payButton(): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll("button")).find((b) =>
    /kitchen closed/i.test(b.textContent ?? ""),
  );
  expect(button, "kitchen-closed pay CTA is rendered").toBeDefined();
  return button as HTMLButtonElement;
}

describe("checkout pay CTA — blocked but perceivable", () => {
  it("stays focusable with the kitchen reason in the accessible description", async () => {
    await mount();
    await act(async () => seedReadyTakeawayQuote());
    await act(async () => {});
    const pay = payButton();

    // Reachable by Tab: no native disabled, no negative tabindex.
    expect(pay.disabled).toBe(false);
    expect(pay.tabIndex).toBeGreaterThanOrEqual(0);
    pay.focus();
    expect(document.activeElement).toBe(pay);

    // The block is announced instead of living in a title-only tooltip.
    expect(pay.getAttribute("aria-disabled")).toBe("true");
    const describedBy = pay.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    const reason = document.getElementById(describedBy!)?.textContent ?? "";
    // The associated reason is the same sentence the CTA already exposes.
    expect(reason).toBe(pay.getAttribute("title"));
    expect(reason).toBe(
      kitchenClosedMessage({
        closedByStaff: false,
        openLabel: "11:00 AM",
        hoursInvalid: false,
        hoursUnconfigured: false,
      }),
    );
  });

  it("is a no-op while blocked: no validation, no order, no gateway", async () => {
    await mount();
    await act(async () => seedReadyTakeawayQuote());
    await act(async () => {});
    const pay = payButton();
    vi.clearAllMocks();

    await act(async () => {
      pay.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    await act(async () => {});

    expect(fixture.cart.validateCart).not.toHaveBeenCalled();
    expect(fixture.createOrder).not.toHaveBeenCalled();
    expect(fixture.postCash).not.toHaveBeenCalled();
    expect(fixture.createPaymentOrder).not.toHaveBeenCalled();
    expect(fixture.gatewayCreate).not.toHaveBeenCalled();
  });

  it("keyboard activation while blocked selects nothing and starts nothing", async () => {
    await mount();
    await act(async () => seedReadyTakeawayQuote());
    await act(async () => {});
    const pay = payButton();
    vi.clearAllMocks();

    // Keyboard activation dispatches a click on a native button; jsdom does
    // not synthesize that click, so the click path above is the behavioural
    // proof — here the key press itself must still cause no side effect.
    pay.focus();
    pay.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    pay.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", bubbles: true }));
    await act(async () => {});

    expect(fixture.cart.validateCart).not.toHaveBeenCalled();
    expect(fixture.createOrder).not.toHaveBeenCalled();
    expect(fixture.createPaymentOrder).not.toHaveBeenCalled();
  });
});
