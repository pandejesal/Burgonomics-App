/**
 * Unit/synthetic scenarios — NOT runtime evidence: this suite mounts the real
 * payment route with faked repositories inside jsdom. Nothing here performs a
 * live call or represents production behaviour.
 *
 * SYNTHETIC SAFETY SCENARIO — deep-linked cart line with a tampered price.
 *
 * Audit 2026-12-01 §1: `burg.cart` is device-local and writable, and /payment is
 * a public route. A non-resume visit is priced by re-reading those persisted
 * lines (`cartRepository.calculateTotals`), so before this fix a deep link with
 * `{unitPrice: 1}` displayed ₹1.00 as "To Pay" behind a live Pay button. The
 * server's reprice dialog backstopped the actual charge, but the honest
 * contract is that no amount is presented — and no CTA enabled — until the
 * living menu has confirmed the line prices on THIS mount, exactly like
 * checkout and cart.
 *
 * Rendered, behavioural assertions only: the failure mode is the DOM state of
 * the real route, not a local formula.
 */
/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => {
  const cartState = {
    lines: [
      {
        lineId: "l1",
        productId: "p1",
        storeId: "store-A",
        name: "Test Burger",
        quantity: 1,
        // The tampered, device-written estimate the route must never bill.
        unitPrice: 1,
        modifiers: [],
        availability: "available" as const,
      },
    ],
    promo: null,
  };
  const checkoutState = {
    orderNotes: "",
    deliveryInstructions: "",
    pickupInstructions: "",
    diningNotes: "",
    tipAmount: 0,
    loyaltyPointsToRedeem: 0,
    tableNumber: "",
  };
  return {
    hydration: { value: true },
    cartState,
    checkoutState,
    calculateTotals: vi.fn(),
    validatePrices: vi.fn(),
    createCashOrder: vi.fn(),
    navigate: vi.fn(),
    toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
  };
});

const validateForPayment = vi.hoisted(() =>
  vi.fn(async () => ({ success: true as const, data: { valid: true, issues: [] } })),
);
const createPaymentOrder = vi.hoisted(() => vi.fn());

const totals = (grandTotal: number) => ({
  success: true as const,
  data: {
    subtotal: grandTotal,
    itemDiscount: 0,
    promoDiscount: 0,
    taxes: 0,
    cgst: 0,
    sgst: 0,
    gstRate: 0.05,
    deliveryFee: 0,
    packingFee: 0,
    grandTotal,
    currency: "INR" as const,
  },
});

/* ── framework / shell ─────────────────────────────────────────────────── */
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

/* ── shared hooks / services ───────────────────────────────────────────── */
vi.mock("@/shared/hooks/useHydrated", () => ({ useHydrated: () => fixture.hydration.value }));
vi.mock("@/core/state/appConfigStore", () => ({
  useAppConfig: Object.assign(
    (select: (s: { isOnline: boolean }) => unknown) => select({ isOnline: true }),
    { getState: () => ({ isOnline: true }) },
  ),
}));
vi.mock("@/core/config/env", () => ({
  appConfig: { integrations: { razorpayKeyId: "" } },
  isDev: () => true,
  isReleaseBuild: () => false,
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
vi.mock("@/shared/components/feedback/AppToaster", () => ({
  toast: { success: fixture.toast.success, error: fixture.toast.error, info: fixture.toast.info },
}));

/* ── feature stores / repos (faked) ────────────────────────────────────── */
vi.mock("@/features/cart", () => ({
  cartRepository: {
    calculateTotals: fixture.calculateTotals,
    validateAndRefreshPriceLock: fixture.validatePrices,
    clear: vi.fn(async () => ({})),
  },
  useCartStore: Object.assign(
    (select: (s: typeof fixture.cartState) => unknown) => select(fixture.cartState),
    { getState: () => fixture.cartState },
  ),
  selectItemCount: (s: { lines: unknown[] }) => s.lines.length,
}));
vi.mock("@/features/checkout", () => {
  // A fixed usable server quote: this suite is about the client price gate that
  // runs BEFORE the bill is computed, not the quote machine.
  const readyFees = {
    status: "ready" as const,
    orderType: "delivery" as const,
    packagingFee: 0,
    deliveryFee: 0,
    deliveryQuoteId: "q_test",
    provider: "test",
    expiresAt: Date.now() + 3_600_000,
  };
  const readyView = {
    payEnabled: true,
    status: "ready" as const,
    message: null,
    canRetry: false,
    showTotal: true,
    takeawaySelectable: false,
    storeNotLinked: false,
  };
  return {
    useCheckoutStore: Object.assign(
      (select: (s: typeof fixture.checkoutState) => unknown) => select(fixture.checkoutState),
      { getState: () => ({ ...fixture.checkoutState, checkoutFees: readyFees, reset: vi.fn() }) },
    ),
    useCheckoutFees: () => ({
      state: readyFees,
      view: readyView,
      refresh: vi.fn(async () => readyFees),
    }),
    deliveryQuoteView: () => readyView,
    isDeliveryQuoteRefusal: () => false,
    ReviewItemsList: () => null,
  };
});
vi.mock("@/features/stores/state/storeStore", () => {
  const state = {
    activeStore: {
      id: "store-A",
      name: "Surat Vesu",
      area: "Vesu",
      etaMinutes: 30,
      supports: { delivery: true, takeaway: true, dineIn: false },
    },
    fulfillment: "delivery",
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
      if (mode === "delivery") return !!store.supports?.delivery;
      if (mode === "takeaway") return !!store.supports?.takeaway;
      if (mode === "dinein") return !!store.supports?.dineIn;
      return false;
    },
  };
});
vi.mock("@/features/auth/state/authStore", () => {
  const authState = {
    user: { id: "cust_price", name: "Test Customer", phone: "+910000000000" },
    isBootstrapped: true,
  };
  return {
    useAuthStore: Object.assign((select: (s: typeof authState) => unknown) => select(authState), {
      getState: () => authState,
    }),
    selectIsAuthenticated: (s: { user: unknown }) => !!s.user,
  };
});
vi.mock("@/features/addresses", () => ({
  useAddressStore: (select: (s: unknown) => unknown) => select({ items: [], selectedId: null }),
  selectSelectedAddress: () => null,
}));
vi.mock("@/features/orders", () => ({
  orderRepository: {
    createOnlineDraft: vi.fn(),
    createCashOrder: fixture.createCashOrder,
    pendingCashAttempt: () => null,
    pendingCashOrderId: () => null,
    finalizePaidOrder: vi.fn(),
    markPaymentFailed: vi.fn(),
  },
}));
vi.mock("@/features/payments/components/PaymentRecoveryPanel", () => ({
  PaymentRecoveryPanel: () => null,
}));
// Keep the REAL payment store (the route resets it on mount).
vi.mock("@/features/payments", async () => {
  const { usePaymentStore } = await vi.importActual<
    typeof import("@/features/payments/state/paymentStore")
  >("@/features/payments/state/paymentStore");
  return {
    usePaymentStore,
    paymentRepository: {
      validateForPayment,
      createPaymentOrder,
      verifyPayment: vi.fn(),
      cancelPayment: vi.fn(),
    },
    razorpayAdapter: { initialize: vi.fn(async () => {}), openCheckout: vi.fn(async () => {}) },
    PaymentMethodList: () => null,
    SecurePaymentBadge: () => null,
    RazorpayModalHandler: () => null,
  };
});

import { Route as PaymentRoute } from "./payment";
import { usePaymentStore } from "@/features/payments/state/paymentStore";

const PaymentPage = (PaymentRoute as unknown as { options: { component: React.ComponentType } })
  .options.component;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  fixture.calculateTotals.mockReset();
  fixture.validatePrices.mockReset();
  fixture.cartState.lines = [
    {
      lineId: "l1",
      productId: "p1",
      storeId: "store-A",
      name: "Test Burger",
      quantity: 1,
      unitPrice: 1,
      modifiers: [],
      availability: "available" as const,
    },
  ];
  fixture.validatePrices.mockResolvedValue({
    success: true,
    data: { revalidated: true, messages: [] },
  });
  fixture.calculateTotals.mockResolvedValue(totals(1));
  validateForPayment.mockResolvedValue({ success: true, data: { valid: true, issues: [] } });
  createPaymentOrder.mockResolvedValue({
    success: true as const,
    data: {
      orderId: "order_price_verified_synth",
      amount: 199,
      currency: "INR",
      receipt: "rcpt_synth",
      keyId: "rzp_test_synth",
    },
  });
  usePaymentStore.getState().reset();
  sessionStorage.clear();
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

function buttonWithText(text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll("button")).find((b) =>
    b.textContent?.includes(text),
  );
}

/**
 * The sticky "To Pay" bar: its label span plus whatever it currently presents
 * (amount, dash and/or the re-checking caption).
 */
function stickyBar(): string {
  const label = Array.from(container.querySelectorAll("span")).find(
    (node) => node.textContent?.trim() === "To Pay",
  );
  return label?.parentElement?.textContent ?? "";
}

async function mountPayment() {
  await act(async () => root.render(<PaymentPage />));
  await act(async () => {});
}

describe("payment route — persisted cart prices are not payable before re-check", () => {
  it("[synthetic] a deep-linked ₹1 cart line is never presented while the live menu is unanswered", async () => {
    let finishReprice: (value: unknown) => void = () => {};
    fixture.validatePrices.mockReturnValue(
      new Promise((resolve) => {
        finishReprice = resolve;
      }),
    );

    await mountPayment();

    // No amount, honest "re-checking" copy, and no payable CTA.
    expect(stickyBar()).toContain("—");
    expect(stickyBar().toLowerCase()).toContain("re-checking");
    expect(stickyBar()).not.toContain("1.00");
    const pay = buttonWithText("Pay Online");
    expect(pay).toBeDefined();
    // Blocked but perceivable: focusable with aria-disabled (no native
    // disabled); the reason is in the accessible description, not title-only.
    expect(pay!.disabled).toBe(false);
    expect(pay!.getAttribute("aria-disabled")).toBe("true");
    expect(pay!.getAttribute("title")).toContain("Re-checking");
    const describedBy = pay!.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)?.textContent).toContain("Re-checking");

    // The bill is not even computed from the unverified line.
    expect(fixture.calculateTotals).not.toHaveBeenCalled();

    // The real repository rewrites the line price from the live menu; the
    // double mirrors that by exposing the catalogue figure for the totals.
    await act(async () => {
      fixture.cartState.lines = [{ ...fixture.cartState.lines[0], unitPrice: 199 }];
      fixture.calculateTotals.mockResolvedValue(totals(199));
      finishReprice({ success: true, data: { revalidated: true, messages: [] } });
    });
    await act(async () => {});

    // Verified: the catalogue price is the one presented, and PAY is live.
    expect(fixture.calculateTotals).toHaveBeenCalled();
    expect(stickyBar()).toContain("199.00");
    expect(stickyBar()).not.toContain("₹1.00");
    expect(buttonWithText("Pay Online")!.disabled).toBe(false);
  });

  it("[synthetic] a failed live-menu re-check pauses payment instead of billing the cached price", async () => {
    fixture.validatePrices.mockResolvedValue({
      success: false,
      error: { code: "MENU_FETCH_FAILED", message: "offline" },
    });

    await mountPayment();

    const alert = container.querySelector('[role="alert"]');
    expect(alert, "reprice failure alert").not.toBeNull();
    expect(alert!.textContent?.toLowerCase()).toContain("couldn't re-check today's prices");
    // Blocked but perceivable: focusable with aria-disabled (no native
    // disabled); the visible alert carries the reason on this screen.
    expect(buttonWithText("Pay Online")!.disabled).toBe(false);
    expect(buttonWithText("Pay Online")!.getAttribute("aria-disabled")).toBe("true");
    expect(stickyBar()).not.toContain("1.00");
    // Raw transport text never reaches customer copy.
    expect(container.textContent).not.toContain("MENU_FETCH_FAILED");
    expect(container.textContent).not.toContain("offline");
  });

  it("[synthetic] the re-check alert's Retry re-runs the verification and releases the bill", async () => {
    fixture.validatePrices.mockResolvedValueOnce({
      success: false,
      error: { code: "MENU_FETCH_FAILED", message: "offline" },
    });
    fixture.validatePrices.mockResolvedValueOnce({
      success: true,
      data: { revalidated: true, messages: [] },
    });

    await mountPayment();
    // Blocked but perceivable: focusable with aria-disabled (no native disabled).
    expect(buttonWithText("Pay Online")!.disabled).toBe(false);
    expect(buttonWithText("Pay Online")!.getAttribute("aria-disabled")).toBe("true");

    await act(async () => buttonWithText("Retry")!.click());
    await act(async () => {});

    expect(fixture.validatePrices).toHaveBeenCalledTimes(2);
    expect(fixture.calculateTotals).toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });
});
