/**
 * Regression — two /payment defects:
 *
 * 1. Duplicate-charge guard: the pay CTA's pending-cash exemption (recover a
 *    saved cash attempt even when the live bill/quote/offline state blocks a
 *    fresh payment) also exempted `payBlocked`. With a reconciliation record
 *    open (gateway money unproven) plus a saved cash attempt, the button
 *    read "Payment under review" yet a tap replayed the cash order. The
 *    block must outrank the exemption, and `startPayment` must refuse at
 *    its own action boundary.
 *
 * 2. Cash tender: the stale-selection correction fired while the bill was
 *    still unknown (`displayedBillTotal === undefined` answers not-allowed),
 *    flipping a restored cash selection to online and leaving a permanent
 *    "bill is still being calculated" alert after the real under-cap bill
 *    loaded. The correction must wait for a bill (offering stays gated).
 */
/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const UID = "cust_a";

const fixture = vi.hoisted(() => {
  const line = {
    lineId: "l1",
    productId: "p1",
    storeId: "store-A",
    name: "Test Burger",
    quantity: 1,
    unitPrice: 400,
    modifiers: [],
    availability: "available" as const,
  };
  const readyFees = (cashOnDelivery?: { enabled: boolean; maxOrderValuePaise?: number }) => ({
    status: "ready" as const,
    orderType: "takeaway" as const,
    packagingFee: 0,
    deliveryFee: 0,
    deliveryQuoteId: "q_test",
    provider: "test",
    expiresAt: Date.now() + 3_600_000,
    ...(cashOnDelivery ? { cashOnDelivery } : {}),
  });
  return {
    cartState: { lines: [line], promo: null },
    line,
    fees: readyFees({ enabled: true }),
    pendingCash: null as {
      record: {
        orderId: string;
        confirmed: boolean;
        /** Present on real records: send proof + generation drive the lifecycle. */
        sent?: boolean;
        generation?: number;
        request: Record<string, unknown>;
      };
      matchesBasket: boolean;
    } | null,
    grandTotal: 400,
    calculateTotals: vi.fn(),
    cartClear: vi.fn(async () => ({})),
    getOrder: vi.fn(),
    createCashOrder: vi.fn(),
    createPaymentOrder: vi.fn(),
    validateForPayment: vi.fn(),
    verifyPayment: vi.fn(),
    initialize: vi.fn(async () => {}),
    openCheckout: vi.fn(),
    navigate: vi.fn(),
    toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
  };
});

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
vi.mock("@/shared/hooks/useHydrated", () => ({ useHydrated: () => true }));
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

vi.mock("@/features/cart", () => ({
  cartRepository: { calculateTotals: fixture.calculateTotals, clear: fixture.cartClear },
  useCartStore: Object.assign(
    (select: (s: typeof fixture.cartState) => unknown) => select(fixture.cartState),
    { getState: () => fixture.cartState },
  ),
  selectItemCount: (s: { lines: unknown[] }) => s.lines.length,
}));
vi.mock("@/features/checkout", () => {
  const readyView = {
    payEnabled: true,
    status: "ready" as const,
    message: null,
    canRetry: false,
    showTotal: true,
    takeawaySelectable: false,
    storeNotLinked: false,
  };
  const checkoutState = {
    orderNotes: "",
    deliveryInstructions: "",
    pickupInstructions: "",
    diningNotes: "",
  };
  return {
    useCheckoutStore: Object.assign(
      (select: (s: typeof checkoutState) => unknown) => select(checkoutState),
      { getState: () => ({ ...checkoutState, checkoutFees: fixture.fees }) },
    ),
    useCheckoutFees: () => ({
      state: fixture.fees,
      view: readyView,
      refresh: vi.fn(async () => fixture.fees),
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
      pickupEtaMinutes: 15,
      supports: { delivery: true, takeaway: true, dineIn: true },
    },
    fulfillment: "takeaway" as const,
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
    user: { id: "cust_a", name: "Test Customer", phone: "+910000000000" },
    isBootstrapped: true,
  };
  return {
    currentIdentityEpoch: () => 0,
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
    pendingCashAttempt: () => fixture.pendingCash,
    pendingCashOrderId: () => null,
    createCashOrder: fixture.createCashOrder,
    finalizePaidOrder: vi.fn(async () => ({ success: true, data: { id: "ord_x" } })),
    getOrder: fixture.getOrder,
    markPaymentFailed: vi.fn(async () => ({})),
  },
}));
vi.mock("@/features/payments/components/PaymentRecoveryPanel", () => ({
  PaymentRecoveryPanel: () => null,
}));
vi.mock("@/features/payments", async () => {
  const { usePaymentStore } = await vi.importActual<
    typeof import("@/features/payments/state/paymentStore")
  >("@/features/payments/state/paymentStore");
  return {
    usePaymentStore,
    paymentRepository: {
      validateForPayment: fixture.validateForPayment,
      createPaymentOrder: fixture.createPaymentOrder,
      verifyPayment: fixture.verifyPayment,
      loadPendingGatewayResult: () => null,
      clearPendingGatewayResult: vi.fn(),
      persistPendingGatewayResult: vi.fn(),
      cancelPayment: vi.fn(async () => ({ success: true })),
    },
    razorpayAdapter: { initialize: fixture.initialize, openCheckout: fixture.openCheckout },
    PaymentMethodList: () => null,
    SecurePaymentBadge: () => null,
    RazorpayModalHandler: () => null,
  };
});

import { Route as PaymentRoute } from "./payment";
import {
  usePaymentStore,
  persistPaymentReconciliation,
} from "@/features/payments/state/paymentStore";

const PaymentPage = (PaymentRoute as unknown as { options: { component: React.ComponentType } })
  .options.component;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  usePaymentStore.getState().reset();
  fixture.cartState.lines = [fixture.line];
  fixture.pendingCash = null;
  fixture.grandTotal = 400;
  fixture.fees = {
    status: "ready" as const,
    orderType: "takeaway" as const,
    packagingFee: 0,
    deliveryFee: 0,
    deliveryQuoteId: "q_test",
    provider: "test",
    expiresAt: Date.now() + 3_600_000,
    cashOnDelivery: { enabled: true },
  };
  fixture.calculateTotals.mockImplementation(async () => ({
    success: true as const,
    data: {
      subtotal: fixture.grandTotal,
      itemDiscount: 0,
      promoDiscount: 0,
      taxes: 0,
      cgst: 0,
      sgst: 0,
      gstRate: 0.05,
      deliveryFee: 0,
      packingFee: 0,
      grandTotal: fixture.grandTotal,
      currency: "INR" as const,
    },
  }));
  fixture.validateForPayment.mockResolvedValue({
    success: true,
    data: { valid: true, issues: [] },
  });
  fixture.createCashOrder.mockResolvedValue({
    success: true,
    data: { id: "ord_cash_attempt", cashDuePaise: 40_000 },
  });
  fixture.createPaymentOrder.mockResolvedValue({
    success: true,
    data: { orderId: "rzp_1", amount: 400, currency: "INR", receipt: "r1", keyId: "k" },
  });
  fixture.getOrder.mockResolvedValue({
    success: true,
    data: {
      id: "ord_x",
      payment: { status: "pending", transactionId: null },
      reconciliation: null,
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
  await act(async () => root.render(<PaymentPage />));
  await act(async () => {});
  await act(async () => {});
  await act(async () => {});
}

function ctaWithText(text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
    b.textContent?.includes(text),
  );
}

describe("payment route — reconciliation block outranks pending-cash recovery", () => {
  it("a saved cash attempt cannot replay while a gateway outcome is unproven", async () => {
    fixture.pendingCash = {
      record: { orderId: "ord_cash_attempt", confirmed: false, request: {} },
      matchesBasket: true,
    };
    persistPaymentReconciliation(UID, {
      internalOrderId: "ord_x",
      gatewayOrderId: "order_rzp_x",
      reason: "PAYMENT_SYNC_PENDING",
      basketHash: null,
    });

    await mount();

    expect(usePaymentStore.getState().reconciliationPending).toBe(true);
    const cta = ctaWithText("Payment under review");
    expect(cta).toBeDefined();
    // Blocked but perceivable: focusable, aria-disabled, reason described —
    // the pending-cash exemption must not make it an actionable tap.
    expect(cta!.disabled).toBe(false);
    expect(cta!.getAttribute("aria-disabled")).toBe("true");
    const describedBy = cta!.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)?.textContent).toContain("do not pay again");

    await act(async () => cta!.click());
    await act(async () => {});

    expect(fixture.createCashOrder).not.toHaveBeenCalled();
    expect(fixture.createPaymentOrder).not.toHaveBeenCalled();
    expect(fixture.initialize).not.toHaveBeenCalled();
    expect(fixture.openCheckout).not.toHaveBeenCalled();
  });
});

describe("payment route — cash tender waits for a known bill", () => {
  it("a cash selection made while the bill is unknown survives once an under-cap bill loads", async () => {
    fixture.fees = {
      status: "ready" as const,
      orderType: "takeaway" as const,
      packagingFee: 0,
      deliveryFee: 0,
      deliveryQuoteId: "q_test",
      provider: "test",
      expiresAt: Date.now() + 3_600_000,
      cashOnDelivery: { enabled: true, maxOrderValuePaise: 50_000 },
    };
    fixture.grandTotal = 400;
    const totalsResult = {
      success: true as const,
      data: {
        subtotal: 400,
        itemDiscount: 0,
        promoDiscount: 0,
        taxes: 0,
        cgst: 0,
        sgst: 0,
        gstRate: 0.05,
        deliveryFee: 0,
        packingFee: 0,
        grandTotal: 400,
        currency: "INR" as const,
      },
    };
    // Hold the bill unknown: every totals read parks until released.
    let released = false;
    const parked: Array<(v: typeof totalsResult) => void> = [];
    fixture.calculateTotals.mockImplementation(
      () =>
        new Promise<typeof totalsResult>((resolve) => {
          if (released) resolve(totalsResult);
          else parked.push(resolve);
        }),
    );

    // Mount effects + price gate settle; totals still pending (no bill yet).
    await act(async () => root.render(<PaymentPage />));
    await act(async () => {});
    await act(async () => {});
    // Selection restored/changed during the unknown-bill window.
    await act(async () => {
      usePaymentStore.setState({ method: "cash" });
    });
    await act(async () => {});

    released = true;
    for (const resolve of parked.splice(0)) resolve(totalsResult);
    await act(async () => {});
    await act(async () => {});
    await act(async () => {});

    expect(usePaymentStore.getState().method).toBe("cash");
    expect(container.textContent).not.toContain("bill is still being calculated");
    expect(ctaWithText("Place Order")).toBeDefined();
  });
});

describe("payment route - a saved cash attempt never submits a COD order the tender does not own", () => {
  /** Reachable CTA while a saved cash attempt exists (the exemption keeps it live). */
  function payCta(): HTMLButtonElement | undefined {
    return Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (button) =>
        /Pay Online|To Pay|Place Order|Retry checkout/.test(button.textContent ?? "") &&
        button.getAttribute("role") !== "radio",
    );
  }

  it("refuses to place the COD order while the customer selected Pay Online", async () => {
    fixture.pendingCash = {
      record: {
        orderId: "ord_cash_unknown",
        confirmed: false,
        sent: true,
        request: { expectedTotalPaise: 40_000 },
      },
      matchesBasket: true,
    };
    usePaymentStore.setState({ method: "online" });
    await mount();

    const cta = payCta();
    expect(cta).toBeDefined();
    await act(async () => cta!.click());
    await act(async () => {});

    // A COD order must never be placed from an online-labelled action, and the
    // outcome-unknown attempt must not be retired on a guess either.
    expect(fixture.createCashOrder).not.toHaveBeenCalled();
    expect(fixture.createPaymentOrder).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("still unconfirmed");
  });

  it("clears a NEVER-SENT attempt when the live COD gate refuses, instead of looping", async () => {
    // This harness mocks the authStore, so the scoped uid source is null and the
    // pending-cash record lives under the unscoped base key.
    const key = "burgonomics.pendingCashOrder.v1";
    window.localStorage.setItem(
      key,
      JSON.stringify({
        orderId: "ord_cash_never_sent",
        confirmed: false,
        sent: false,
        generation: 1,
        request: { orderId: "ord_cash_never_sent", expectedTotalPaise: 40_000 },
      }),
    );
    fixture.pendingCash = {
      record: {
        orderId: "ord_cash_never_sent",
        confirmed: false,
        sent: false,
        generation: 1,
        request: { expectedTotalPaise: 40_000 },
      },
      matchesBasket: true,
    };
    // Delivery makes cash unavailable (online-only gate).
    fixture.fees = {
      ...fixture.fees,
      orderType: "delivery",
      cashOnDelivery: { enabled: false },
    } as unknown as typeof fixture.fees;
    usePaymentStore.setState({ method: "cash" });
    await mount();

    const cta = payCta();
    expect(cta).toBeDefined();
    await act(async () => cta!.click());
    await act(async () => {});

    expect(fixture.createCashOrder).not.toHaveBeenCalled();
    // Proven no-write: the record is retired so the customer can pay online
    // instead of being re-refused on every tap for its whole TTL.
    expect(window.localStorage.getItem(key)).toBeNull();
    expect(document.body.textContent).toContain("cash");
  });
});
