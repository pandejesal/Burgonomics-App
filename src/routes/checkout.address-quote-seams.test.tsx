/**
 * @vitest-environment jsdom
 * Second-pass seams in checkout.tsx:
 *  1. Address-load failure with a stale cached address: classifyAddressLoad
 *     ranks "error" above "ready", but PAY was enabled and the failure was
 *     never shown when addresses.length > 0 — payment proceeded against an
 *     address the server just failed to confirm.
 *  2. Quote expiry mid-submit: the quote check ran before the validateCart
 *     await; afterwards an expired deliveryQuoteId was sent straight to
 *     createPaymentOrder (status "ready" was the only check).
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const ADDR_FAIL = "We couldn't load your saved addresses. Check your connection and try again.";

const fixture = vi.hoisted(() => {
  const lines = [
    { lineId: "l1", productId: "burger_1", name: "Test Burger", quantity: 1, unitPrice: 249 },
  ];
  return {
    lines,
    cartState: { lines, promo: null, priceLockExpiresAt: null },
    cart: {
      calculateTotals: vi.fn(),
      validateCart: vi.fn(),
      clear: vi.fn(async () => ({ success: true })),
    },
    createPaymentOrder: vi.fn(),
    openCheckout: vi.fn(async () => {}),
    hydrate: vi.fn(),
    onQuote: null as null | (() => unknown),
    navigate: vi.fn(),
    toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
  };
});

vi.mock("sonner", () => ({ toast: fixture.toast }));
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
    <main>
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
  PromoInput: () => null,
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
vi.mock("@/features/checkout/components/QuickAuthSheet", () => ({ QuickAuthSheet: () => null }));
vi.mock("@/features/checkout/services/checkoutQuote", () => ({
  quoteCheckoutFees: vi.fn(async () => fixture.onQuote?.() ?? { status: "ready" }),
}));
vi.mock("@/features/auth/state/authStore", () => {
  const authState = {
    user: { id: "cust_seam", name: "Test Customer", phone: "+910000000000" },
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
    id: "addr_seam",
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
    addressRepository: { hydrate: fixture.hydrate },
  };
});
vi.mock("@/features/cart/repositories/CartRepository", () => ({ cartRepository: fixture.cart }));
vi.mock("@/core/network/httpClient", () => ({ httpClient: { post: vi.fn(async () => ({})) } }));
vi.mock("@/features/auth/utils/scopedPersistence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/auth/utils/scopedPersistence")>()),
  currentScopedUid: () => "cust_seam",
}));
vi.mock("@/features/orders", () => ({
  orderRepository: {
    pendingCashAttempt: () => null,
    createCashOrder: vi.fn(async () => ({ success: false, error: { code: "X", message: "x" } })),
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
    razorpayAdapter: { initialize: vi.fn(async () => {}), openCheckout: fixture.openCheckout },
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
  id: "str_seam",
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

const readyQuote = (id: string, expiresAt: number) => ({
  status: "ready" as const,
  orderType: "delivery" as const,
  packagingFee: 0,
  deliveryFee: 0,
  provider: "test",
  deliveryQuoteId: id,
  expiresAt,
});

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  fixture.onQuote = null;
  fixture.cart.calculateTotals.mockReset();
  fixture.cart.validateCart.mockReset();
  fixture.createPaymentOrder.mockReset();
  fixture.hydrate.mockReset();
  fixture.cart.calculateTotals.mockResolvedValue({
    success: true,
    data: {
      subtotal: 249,
      taxes: 0,
      packingFee: 0,
      deliveryFee: 0,
      promoDiscount: 0,
      loyaltyDiscount: 0,
      grandTotal: 249,
    },
  });
  fixture.cart.validateCart.mockResolvedValue({ success: true, data: { valid: true, issues: [] } });
  fixture.hydrate.mockResolvedValue({ success: true, data: [] });
  usePaymentStore.getState().reset();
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
  vi.restoreAllMocks();
});

async function flush() {
  await act(async () => {});
  await act(async () => {});
}

async function mountAndSeed(quote: ReturnType<typeof readyQuote>) {
  await act(async () => root.render(<CheckoutPage />));
  await flush();
  await act(async () => useCheckoutStore.setState({ checkoutFees: quote }));
  await flush();
}

function payButton(): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll("button")).find((b) =>
    /pay ₹249/i.test(b.textContent ?? ""),
  );
  expect(button, "pay CTA rendered").toBeDefined();
  return button as HTMLButtonElement;
}

async function click(button: HTMLElement) {
  await act(async () => {
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  await flush();
  await flush();
}

describe("checkout seams — address-load failure and quote expiry mid-submit", () => {
  it("blocks PAY and shows the failure when the address read fails despite a cached address", async () => {
    fixture.hydrate.mockResolvedValue({
      success: false,
      error: { code: "ADDR_LOAD_FAILED", message: ADDR_FAIL },
    });
    await mountAndSeed(readyQuote("q_old", Date.now() + 3_600_000));

    expect(container.textContent ?? "").toContain(ADDR_FAIL);
    const pay = payButton();
    expect(pay.getAttribute("aria-disabled")).toBe("true");
    const reason =
      document.getElementById(pay.getAttribute("aria-describedby")!)?.textContent ?? "";
    expect(reason).toContain(ADDR_FAIL);

    // The reload affordance re-runs the read.
    fixture.hydrate.mockClear();
    const retry = Array.from(container.querySelectorAll("button")).find(
      (b) => (b.textContent ?? "").trim() === "Try again",
    );
    expect(retry).toBeDefined();
    await click(retry!);
    expect(fixture.hydrate).toHaveBeenCalled();

    await click(pay);
    expect(fixture.cart.validateCart).not.toHaveBeenCalled();
    expect(fixture.createPaymentOrder).not.toHaveBeenCalled();
  });

  it("never sends a quote that expired during validateCart; it re-quotes and pays on the fresh quote", async () => {
    let validations = 0;
    fixture.cart.validateCart.mockImplementation(async () => {
      validations += 1;
      if (validations === 1) {
        // Quote dies while preflight is in flight.
        useCheckoutStore.setState({ checkoutFees: readyQuote("q_old", Date.now() - 1000) });
      }
      return { success: true, data: { valid: true, issues: [] } };
    });
    fixture.onQuote = () => {
      const fresh = readyQuote("q_new", Date.now() + 3_600_000);
      useCheckoutStore.setState({ checkoutFees: fresh });
      return fresh;
    };
    fixture.createPaymentOrder.mockResolvedValue({
      success: true,
      data: {
        orderId: "order_1234567890abcd",
        amount: 249,
        amountPaise: 24900,
        currency: "INR",
        keyId: "rzp_test_x",
      },
    });
    await mountAndSeed(readyQuote("q_old", Date.now() + 3_600_000));

    await click(payButton());

    const sentIds = fixture.createPaymentOrder.mock.calls.map(
      (call) => (call[0] as { deliveryQuoteId?: string }).deliveryQuoteId,
    );
    expect(sentIds).toEqual(["q_new"]);
  });
});
