/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * /checkout post-gateway recovery regressions:
 *
 *  1. A dismissal persists a do-not-pay record but the dead end must be
 *     resolvable: the SERVER is rechecked, and only a proven non-capture
 *     releases the guard. Unknown/pending/paid outcomes stay blocked.
 *  2. A reload with a surviving gateway return (payment id + signature)
 *     re-runs server verification instead of merely showing a blocked PAY.
 *  3. `modal.ondismiss` fires after the success handler too: onCancel must not
 *     clobber an in-flight verification.
 *  4. Two tabs must not both open the Razorpay modal for the same gateway
 *     order; the losing tab fails soft with clear copy.
 *  5. An uncertain gateway failure keeps a durable trace; only a proven
 *     decline may re-arm PAY.
 */

const UID = "cust_recovery";
const RESULT = {
  orderId: "order_rzp_recovery",
  paymentId: "pay_recovery",
  signature: "sig_recovery",
  method: "online" as const,
  internalOrderId: "ord_internal_recovery",
};

const lockState = { held: false, throwNext: false };

const fixture = vi.hoisted(() => {
  const lines = [{ lineId: "l1", name: "Test Burger", quantity: 1, unitPrice: 199 }];
  const cartState = { lines, promo: null, priceLockExpiresAt: null };
  return {
    lines,
    cartState,
    fulfillment: "delivery" as "delivery" | "takeaway" | "dinein",
    auth: { uid: "cust_recovery", epoch: 0 },
    cart: {
      calculateTotals: vi.fn(),
      validateCart: vi.fn(),
      clear: vi.fn(async () => ({ success: true })),
    },
    createOrder: vi.fn(),
    getOrder: vi.fn(),
    finalizePaidOrder: vi.fn(),
    markPaymentFailed: vi.fn(async () => ({ success: true })),
    createPaymentOrder: vi.fn(),
    verifyPayment: vi.fn(),
    reverifyPendingGatewayReturn: vi.fn(),
    initializeRazorpay: vi.fn(async () => {}),
    openCheckout: vi.fn(),
    paymentRepository: {} as any,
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
    id: "addr_recovery",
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
    getOrder: fixture.getOrder,
  },
}));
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
vi.mock("@/features/checkout/services/checkoutQuote", () => ({
  quoteCheckoutFees: vi.fn(async () => ({ status: "ready" })),
}));

import { useCheckoutStore } from "@/features/checkout";
import {
  computeBasketHash,
  loadPaymentReconciliation,
  persistPaymentReconciliation,
  usePaymentStore,
} from "@/features/payments/state/paymentStore";
import {
  clearPendingGatewayResult,
  loadPendingGatewayResult,
  persistPendingGatewayResult,
} from "@/features/payments/repositories/PaymentRepository";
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

const onlineOrder = () => ({
  success: true as const,
  data: {
    orderId: "order_rzp_recovery",
    amount: 500,
    currency: "INR",
    receipt: "rcpt_recovery",
    keyId: "rzp_test_key",
  },
});

const verified = () => ({
  success: true as const,
  data: { verified: true, confirmedOrderId: "ord_paid_recovery", paymentId: "pay_recovery" },
});

const basketHash = () => computeBasketHash(fixture.cartState.lines, null);

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  fixture.auth.uid = UID;
  fixture.auth.epoch = 0;
  fixture.fulfillment = "delivery";
  fixture.cart.calculateTotals.mockReset();
  fixture.cart.validateCart.mockReset();
  fixture.cart.clear.mockReset().mockResolvedValue({ success: true });
  fixture.createOrder.mockReset();
  fixture.getOrder.mockReset();
  fixture.finalizePaidOrder.mockReset();
  fixture.markPaymentFailed.mockReset().mockResolvedValue({ success: true });
  fixture.createPaymentOrder.mockReset();
  fixture.verifyPayment.mockReset();
  fixture.reverifyPendingGatewayReturn.mockReset();
  fixture.openCheckout.mockReset();
  fixture.initializeRazorpay.mockResolvedValue(undefined);
  fixture.cart.calculateTotals.mockResolvedValue(totals(500, 500));
  fixture.cart.validateCart.mockResolvedValue({ success: true, data: { valid: true, issues: [] } });
  fixture.finalizePaidOrder.mockResolvedValue({
    success: true,
    data: { id: "ord_paid_recovery" },
  });
  Object.assign(fixture.paymentRepository, {
    loadPendingGatewayResult,
    persistPendingGatewayResult,
    clearPendingGatewayResult,
    reverifyPendingGatewayReturn: fixture.reverifyPendingGatewayReturn,
  });
  lockState.held = false;
  lockState.throwNext = false;
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    // Web Lock API fidelity for this suite: ifAvailable yields null while
    // held, and a returned async callback holds the lock until it settles.
    value: {
      request: async (_key: string, optionsOrClaim: any, maybeClaim?: any) => {
        const options = maybeClaim ? optionsOrClaim : undefined;
        const claim = maybeClaim ?? optionsOrClaim;
        if (lockState.throwNext) {
          lockState.throwNext = false;
          throw new Error("lock unavailable");
        }
        if (options?.ifAvailable && lockState.held) return null;
        lockState.held = true;
        try {
          return await claim();
        } finally {
          lockState.held = false;
        }
      },
    },
  });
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
  await act(async () => {});
  await act(async () => {});
}

function payButton(): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll("button")).find(
    (b) =>
      !b.closest("[data-recovery-reason]") &&
      /pay|place order|choose fulfillment|under review|processing order/i.test(b.textContent ?? ""),
  );
  expect(button).toBeDefined();
  return button as HTMLButtonElement;
}

/** The recovery panel's server recheck action (real component, not a stub). */
function recoveryRecheckButton(): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll("[data-recovery-reason] button")).find((b) =>
    /check payment status/i.test(b.textContent ?? ""),
  ) as HTMLButtonElement | undefined;
}

/** Arm the online lane up to the gateway callbacks. */
function armOnline() {
  fixture.createPaymentOrder.mockImplementation(async () => {
    usePaymentStore.getState().setInternalOrderId("ord_internal_recovery");
    usePaymentStore.getState().setGatewayOrderId("order_rzp_recovery");
    return onlineOrder();
  });
  usePaymentStore.getState().setMethod("online");
  usePaymentStore.getState().setInternalOrderId("ord_internal_recovery");
  usePaymentStore.getState().setGatewayOrderId("order_rzp_recovery");
}

function seedInterruptedRecord() {
  persistPaymentReconciliation(UID, {
    internalOrderId: "ord_internal_recovery",
    gatewayOrderId: "order_rzp_recovery",
    reason: "PAYMENT_SYNC_PENDING",
    basketHash: basketHash(),
  });
}

describe("checkout — dismissal recovery releases only on server proof", () => {
  it("releases the guard when the server proves nothing was captured", async () => {
    armOnline();
    fixture.openCheckout.mockImplementation(async (handlers: { onCancel: () => void }) => {
      handlers.onCancel();
    });
    fixture.getOrder.mockResolvedValue({
      success: true,
      data: {
        id: "ord_internal_recovery",
        payment: { status: "failed" },
        reconciliation: null,
      },
    });
    await mount();
    await act(async () => payButton().click());
    await act(async () => {});

    expect(fixture.getOrder).toHaveBeenCalledWith("ord_internal_recovery");
    expect(loadPaymentReconciliation(UID)).toBeNull();
    const store = usePaymentStore.getState();
    expect(store.reconciliationPending).toBe(false);
    expect(store.status).toBe("failed");
    expect(store.failure?.retryable).toBe(true);
    expect(payButton().getAttribute("aria-disabled")).not.toBe("true");
  });

  it("keeps the guard when capture is unknown (pending order)", async () => {
    armOnline();
    fixture.openCheckout.mockImplementation(async (handlers: { onCancel: () => void }) => {
      handlers.onCancel();
    });
    fixture.getOrder.mockResolvedValue({
      success: true,
      data: {
        id: "ord_internal_recovery",
        payment: { status: "pending" },
        reconciliation: null,
      },
    });
    await mount();
    await act(async () => payButton().click());
    await act(async () => {});

    expect(loadPaymentReconciliation(UID)).not.toBeNull();
    expect(usePaymentStore.getState().reconciliationPending).toBe(true);
    expect(payButton().getAttribute("aria-disabled")).toBe("true");
  });

  it("keeps the guard when the server read fails", async () => {
    armOnline();
    fixture.openCheckout.mockImplementation(async (handlers: { onCancel: () => void }) => {
      handlers.onCancel();
    });
    fixture.getOrder.mockResolvedValue({
      success: false,
      error: { code: "UNAVAILABLE", message: "read failed", retryable: true },
    });
    await mount();
    await act(async () => payButton().click());
    await act(async () => {});

    expect(loadPaymentReconciliation(UID)).not.toBeNull();
    expect(usePaymentStore.getState().reconciliationPending).toBe(true);
  });

  it("releases when the order is terminal and the payment carries no money marker", async () => {
    armOnline();
    fixture.openCheckout.mockImplementation(async (handlers: { onCancel: () => void }) => {
      handlers.onCancel();
    });
    // The unpaid-expiry sweep cancelled it; the payment was never attempted, so
    // it still reads "pending" (the bug this release rule closes).
    fixture.getOrder.mockResolvedValue({
      success: true,
      data: {
        id: "ord_internal_recovery",
        status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
        payment: { status: "pending" },
        reconciliation: null,
      },
    });
    await mount();
    await act(async () => payButton().click());
    await act(async () => {});

    expect(loadPaymentReconciliation(UID)).toBeNull();
    expect(usePaymentStore.getState().reconciliationPending).toBe(false);
    expect(usePaymentStore.getState().status).toBe("failed");
  });

  it("keeps the guard when a terminal order still carries a payment id", async () => {
    armOnline();
    fixture.openCheckout.mockImplementation(async (handlers: { onCancel: () => void }) => {
      handlers.onCancel();
    });
    fixture.getOrder.mockResolvedValue({
      success: true,
      data: {
        id: "ord_internal_recovery",
        status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
        payment: { status: "pending", transactionId: "pay_late_capture" },
        reconciliation: null,
      },
    });
    await mount();
    await act(async () => payButton().click());
    await act(async () => {});

    expect(loadPaymentReconciliation(UID)).not.toBeNull();
    expect(usePaymentStore.getState().reconciliationPending).toBe(true);
  });

  it("keeps the guard when a terminal order's payment is authorized or awaiting capture", async () => {
    for (const status of ["authorized", "awaiting_capture"]) {
      localStorage.clear();
      usePaymentStore.getState().reset();
      armOnline();
      fixture.openCheckout.mockImplementation(async (handlers: { onCancel: () => void }) => {
        handlers.onCancel();
      });
      fixture.getOrder.mockResolvedValue({
        success: true,
        data: {
          id: "ord_internal_recovery",
          status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
          payment: { status },
          reconciliation: null,
        },
      });
      await mount();
      await act(async () => payButton().click());
      await act(async () => {});

      expect(loadPaymentReconciliation(UID), status).not.toBeNull();
      expect(usePaymentStore.getState().reconciliationPending, status).toBe(true);
      await act(async () => root.unmount());
      container.remove();
      container = document.createElement("div");
      document.body.append(container);
      root = createRoot(container);
    }
  });

  it("keeps the guard when a terminal order carries a reconciliation marker", async () => {
    armOnline();
    fixture.openCheckout.mockImplementation(async (handlers: { onCancel: () => void }) => {
      handlers.onCancel();
    });
    fixture.getOrder.mockResolvedValue({
      success: true,
      data: {
        id: "ord_internal_recovery",
        status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
        payment: { status: "pending" },
        reconciliation: { state: "payment_review", reason: "capture_on_cancelled_order" },
      },
    });
    await mount();
    await act(async () => payButton().click());
    await act(async () => {});

    expect(loadPaymentReconciliation(UID)).not.toBeNull();
    expect(usePaymentStore.getState().reconciliationPending).toBe(true);
  });

  it("the recovery panel's Check payment status re-runs the server check and releases", async () => {
    armOnline();
    fixture.openCheckout.mockImplementation(async (handlers: { onCancel: () => void }) => {
      handlers.onCancel();
    });
    // First read (right after the dismissal): still live/pending → guard held.
    fixture.getOrder.mockResolvedValueOnce({
      success: true,
      data: {
        id: "ord_internal_recovery",
        status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
        payment: { status: "pending" },
        reconciliation: null,
      },
    });
    await mount();
    await act(async () => payButton().click());
    await act(async () => {});
    expect(loadPaymentReconciliation(UID)).not.toBeNull();
    expect(recoveryRecheckButton()).toBeDefined();

    // The sweep has now cancelled the unpaid order → the action releases.
    fixture.getOrder.mockResolvedValue({
      success: true,
      data: {
        id: "ord_internal_recovery",
        status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
        payment: { status: "pending" },
        reconciliation: null,
      },
    });
    await act(async () => recoveryRecheckButton()!.click());
    await act(async () => {});

    expect(fixture.getOrder).toHaveBeenCalledTimes(2);
    expect(loadPaymentReconciliation(UID)).toBeNull();
    expect(usePaymentStore.getState().reconciliationPending).toBe(false);
  });

  it("a second tap on Check payment status cannot start a second server check", async () => {
    armOnline();
    fixture.openCheckout.mockImplementation(async (handlers: { onCancel: () => void }) => {
      handlers.onCancel();
    });
    fixture.getOrder.mockResolvedValue({
      success: true,
      data: {
        id: "ord_internal_recovery",
        status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
        payment: { status: "pending" },
        reconciliation: null,
      },
    });
    await mount();
    await act(async () => payButton().click());
    await act(async () => {});
    expect(fixture.getOrder).toHaveBeenCalledTimes(1);

    let settleRead!: (value: unknown) => void;
    fixture.getOrder.mockImplementation(
      () => new Promise((resolve) => (settleRead = resolve)),
    );
    const action = recoveryRecheckButton()!;
    await act(async () => {
      // Double tap in the same tick: the synchronous ref guard must collapse
      // them before the disabled state can render.
      action.click();
      action.click();
      await Promise.resolve();
    });
    expect(fixture.getOrder).toHaveBeenCalledTimes(2);
    // Progress is visible and the action is disabled while the read is open.
    expect(recoveryRecheckButton()!.getAttribute("aria-busy")).toBe("true");
    expect(recoveryRecheckButton()!.disabled).toBe(true);

    await act(async () => {
      settleRead({
        success: true,
        data: {
          id: "ord_internal_recovery",
          status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
          payment: { status: "pending" },
          reconciliation: null,
        },
      });
    });
    // Still held: the order is live.
    expect(loadPaymentReconciliation(UID)).not.toBeNull();
  });
});

describe("checkout — reload with a surviving gateway return", () => {
  it("re-runs server verification and finalizes instead of dead-ending", async () => {
    seedInterruptedRecord();
    persistPendingGatewayResult(UID, RESULT, basketHash());
    fixture.reverifyPendingGatewayReturn.mockResolvedValue(verified());
    await mount();

    expect(fixture.reverifyPendingGatewayReturn).toHaveBeenCalledWith(UID);
    expect(fixture.finalizePaidOrder).toHaveBeenCalledWith({
      confirmedOrderId: "ord_internal_recovery",
      transactionId: "pay_recovery",
    });
    // The proof is spent and the record becomes a paid-basket marker (the
    // cart still holds that basket).
    expect(loadPendingGatewayResult(UID)).toBeNull();
    expect(loadPaymentReconciliation(UID)?.finalizedOrderId).toBe("ord_paid_recovery");
    expect(fixture.cart.clear).not.toHaveBeenCalled();
    expect(payButton().getAttribute("aria-disabled")).toBe("true");
  });

  it("keeps the proof and the guard when re-verification is unknown", async () => {
    seedInterruptedRecord();
    persistPendingGatewayResult(UID, RESULT, basketHash());
    fixture.reverifyPendingGatewayReturn.mockResolvedValue({
      success: false,
      error: { code: "GATEWAY_ERROR", message: "gateway unavailable", retryable: true },
    });
    await mount();

    expect(fixture.reverifyPendingGatewayReturn).toHaveBeenCalledWith(UID);
    expect(fixture.finalizePaidOrder).not.toHaveBeenCalled();
    expect(loadPendingGatewayResult(UID)).not.toBeNull();
    expect(usePaymentStore.getState().reconciliationPending).toBe(true);
  });
});

describe("checkout — duplicate gateway callbacks", () => {
  it("verifies and finalizes exactly once for a duplicate onSuccess", async () => {
    armOnline();
    let settleVerify!: (value: unknown) => void;
    fixture.verifyPayment.mockImplementation(
      async () =>
        await new Promise((resolve) => {
          settleVerify = resolve;
        }),
    );
    fixture.openCheckout.mockImplementation(
      async (handlers: { onSuccess: (r: Record<string, unknown>) => Promise<void> }) => {
        void handlers.onSuccess({ ...RESULT });
        // Razorpay can deliver the success handler twice; the second must be
        // a synchronous no-op, not a second verify/finalize.
        void handlers.onSuccess({ ...RESULT });
      },
    );
    await mount();
    await act(async () => payButton().click());
    await act(async () => {});
    expect(fixture.verifyPayment).toHaveBeenCalledTimes(1);

    await act(async () => {
      settleVerify(verified());
    });
    await act(async () => {});

    expect(fixture.verifyPayment).toHaveBeenCalledTimes(1);
    expect(fixture.finalizePaidOrder).toHaveBeenCalledTimes(1);
  });
});

describe("checkout — dismissal after the success callback", () => {
  it("does not clobber an in-flight verification", async () => {
    armOnline();
    let settleVerify!: (value: unknown) => void;
    fixture.verifyPayment.mockImplementation(
      async () =>
        await new Promise((resolve) => {
          settleVerify = resolve;
        }),
    );
    fixture.openCheckout.mockImplementation(
      async (handlers: {
        onSuccess: (r: Record<string, unknown>) => Promise<void>;
        onCancel: () => void;
      }) => {
        // Razorpay fires ondismiss after the success handler; do not await the
        // success (verification is still pending).
        void handlers.onSuccess({ ...RESULT });
        handlers.onCancel();
      },
    );
    await mount();
    await act(async () => payButton().click());
    await act(async () => {});
    expect(fixture.verifyPayment).toHaveBeenCalledTimes(1);

    // The dismissal must not have released the guard: verification still owns
    // the outcome and finalizes exactly once.
    await act(async () => {
      settleVerify(verified());
    });
    await act(async () => {});

    expect(fixture.finalizePaidOrder).toHaveBeenCalledTimes(1);
    expect(fixture.navigate).toHaveBeenCalledTimes(1);
    expect(usePaymentStore.getState().status).toBe("success");
  });
});

describe("checkout — cross-tab gateway lock", () => {
  it("fails soft when a second tab claims the same account+basket", async () => {
    armOnline();
    // Each tab mints its OWN gateway order id (the real defect): a per-order
    // lock would let both through, the basket-scoped lock must not.
    let minted = 0;
    fixture.createPaymentOrder.mockImplementation(async () => {
      minted += 1;
      const orderId = `order_rzp_tab_${minted}`;
      usePaymentStore.getState().setInternalOrderId(`ord_internal_tab_${minted}`);
      usePaymentStore.getState().setGatewayOrderId(orderId);
      return {
        success: true,
        data: {
          orderId,
          amount: 500,
          currency: "INR",
          receipt: `rcpt_tab_${minted}`,
          keyId: "rzp_test_key",
        },
      };
    });
    // Tab A's modal stays open (no callback), so its lock stays held.
    fixture.openCheckout.mockImplementation(async () => {});
    const tabAContainer = document.createElement("div");
    document.body.append(tabAContainer);
    const tabARoot = createRoot(tabAContainer);
    try {
      await act(async () => tabARoot.render(<CheckoutPage />));
      await act(async () => {});
      const tabAPay = Array.from(tabAContainer.querySelectorAll("button")).find((b) =>
        /^pay\b/i.test((b.textContent ?? "").trim()),
      ) as HTMLButtonElement | undefined;
      expect(tabAPay).toBeDefined();
      await act(async () => tabAPay!.click());
      await act(async () => {});
      expect(fixture.openCheckout).toHaveBeenCalledTimes(1);

      // Second tab: same signed-in account and same basket. It must lose the
      // lock BEFORE minting a second gateway order or opening a modal.
      await mount();
      await act(async () => payButton().click());
      await act(async () => {});

      expect(fixture.createPaymentOrder).toHaveBeenCalledTimes(1);
      expect(fixture.openCheckout).toHaveBeenCalledTimes(1);
      expect(container.textContent).toContain("another tab");
      expect(fixture.toast.info).toHaveBeenCalledWith(
        "Finish payment in the other tab",
        expect.anything(),
      );
      // The losing attempt is released: PAY is not left stuck busy.
      expect(payButton().getAttribute("aria-disabled")).not.toBe("true");
    } finally {
      await act(async () => tabARoot.unmount());
      tabAContainer.remove();
    }
  });

  it("opens normally in a single tab", async () => {
    armOnline();
    fixture.openCheckout.mockImplementation(async () => {});
    await mount();
    await act(async () => payButton().click());
    await act(async () => {});

    expect(fixture.openCheckout).toHaveBeenCalledTimes(1);
  });
});

describe("checkout — uncertain gateway failure keeps a durable trace", () => {
  it("persists reconciliation with the known payment id for an uncertain code", async () => {
    armOnline();
    persistPendingGatewayResult(UID, RESULT, basketHash());
    fixture.openCheckout.mockImplementation(
      async (handlers: { onFailure: (e: { code: string }) => void }) => {
        handlers.onFailure({ code: "BAD_REQUEST_ERROR" });
      },
    );
    await mount();
    await act(async () => payButton().click());
    await act(async () => {});

    expect(loadPaymentReconciliation(UID)).toMatchObject({
      internalOrderId: "ord_internal_recovery",
      gatewayOrderId: "order_rzp_recovery",
      reason: "PAYMENT_SYNC_PENDING",
      paymentId: "pay_recovery",
    });
    const store = usePaymentStore.getState();
    expect(store.reconciliationPending).toBe(true);
    expect(store.status).toBe("waiting");
    expect(store.failure?.retryable).toBe(false);
    expect(store.failure?.paymentId).toBe("pay_recovery");
  });

  it("does not attach a stale payment id from another gateway order", async () => {
    armOnline();
    persistPendingGatewayResult(
      UID,
      { ...RESULT, orderId: "order_rzp_other", paymentId: "pay_other" },
      basketHash(),
    );
    fixture.openCheckout.mockImplementation(
      async (handlers: { onFailure: (e: { code: string }) => void }) => {
        handlers.onFailure({ code: "BAD_REQUEST_ERROR" });
      },
    );
    await mount();
    await act(async () => payButton().click());
    await act(async () => {});

    expect(loadPaymentReconciliation(UID)).toMatchObject({
      reason: "PAYMENT_SYNC_PENDING",
      paymentId: null,
    });
    expect(usePaymentStore.getState().failure?.paymentId).toBeUndefined();
  });

  it("still re-arms PAY for a proven decline", async () => {
    armOnline();
    fixture.openCheckout.mockImplementation(
      async (handlers: { onFailure: (e: { code: string }) => void }) => {
        handlers.onFailure({ code: "PAYMENT_DECLINED" });
      },
    );
    await mount();
    await act(async () => payButton().click());
    await act(async () => {});

    expect(loadPaymentReconciliation(UID)).toBeNull();
    expect(usePaymentStore.getState().status).toBe("failed");
    expect(payButton().getAttribute("aria-disabled")).not.toBe("true");
  });

  it("releases a prior guard for this same attempt on a proven decline", async () => {
    armOnline();
    fixture.openCheckout.mockImplementation(
      async (handlers: { onFailure: (e: { code: string }) => void }) => {
        // An earlier uncertain attempt left a durable + in-memory marker for
        // exactly this gateway/internal order and basket.
        persistPaymentReconciliation(UID, {
          internalOrderId: "ord_internal_recovery",
          gatewayOrderId: "order_rzp_recovery",
          reason: "PAYMENT_SYNC_PENDING",
          basketHash: basketHash(),
        });
        usePaymentStore
          .getState()
          .setReconciliation(
            true,
            "PAYMENT_SYNC_PENDING",
            "ord_internal_recovery",
            "order_rzp_recovery",
            basketHash(),
          );
        handlers.onFailure({ code: "PAYMENT_DECLINED" });
      },
    );
    await mount();
    await act(async () => payButton().click());
    await act(async () => {});

    expect(loadPaymentReconciliation(UID)).toBeNull();
    expect(usePaymentStore.getState().reconciliationPending).toBe(false);
    expect(usePaymentStore.getState().status).toBe("failed");
  });

  it("never releases another basket's durable marker on a proven decline", async () => {
    armOnline();
    fixture.openCheckout.mockImplementation(
      async (handlers: { onFailure: (e: { code: string }) => void }) => {
        persistPaymentReconciliation(UID, {
          internalOrderId: "ord_internal_recovery",
          gatewayOrderId: "order_rzp_recovery",
          reason: "PAYMENT_SYNC_PENDING",
          basketHash: "bh_foreign_basket",
        });
        usePaymentStore
          .getState()
          .setReconciliation(
            true,
            "PAYMENT_SYNC_PENDING",
            "ord_internal_recovery",
            "order_rzp_recovery",
            "bh_foreign_basket",
          );
        handlers.onFailure({ code: "PAYMENT_DECLINED" });
      },
    );
    await mount();
    await act(async () => payButton().click());
    await act(async () => {});

    expect(loadPaymentReconciliation(UID)).toMatchObject({
      basketHash: "bh_foreign_basket",
    });
    expect(usePaymentStore.getState().reconciliationPending).toBe(true);
  });
});

describe("checkout — pre-guard exits never clear a concurrent submission", () => {
  it("keeps submission A busy when submission B exits before taking the guard", async () => {
    armOnline();
    // Attempt 1 answers a server total different from the displayed bill, so
    // the reprice dialog opens and its Continue replays handlePlaceOrder later.
    fixture.createPaymentOrder.mockResolvedValueOnce({
      success: true,
      data: {
        orderId: "order_rzp_recovery",
        amount: 600,
        currency: "INR",
        receipt: "rcpt_reprice",
        keyId: "rzp_test_key",
      },
    });
    await mount();
    await act(async () => payButton().click());
    await act(async () => {});
    const dialog = document.querySelector('[role="alertdialog"], [role="dialog"]');
    expect(dialog?.textContent).toContain("600");

    // Submission A parks inside validateCart, holding busy/in-flight.
    let releaseValidate!: (value: unknown) => void;
    fixture.cart.validateCart.mockImplementationOnce(
      async () =>
        await new Promise((resolve) => {
          releaseValidate = resolve;
        }),
    );
    await act(async () => payButton().click());
    await act(async () => {});
    expect(payButton().textContent).toContain("Processing Order");

    // A durable guard appears while A is still pending.
    persistPaymentReconciliation(UID, {
      internalOrderId: "ord_other",
      gatewayOrderId: "order_other",
      reason: "PAYMENT_SYNC_PENDING",
      basketHash: "bh_other",
    });

    // Continue starts submission B, which exits at the pre-guard
    // reconciliation check. It must not clear A's busy/in-flight state.
    const proceed = Array.from(dialog!.querySelectorAll("button")).find(
      (button) => button.textContent === "Continue",
    );
    expect(proceed).toBeDefined();
    await act(async () => proceed!.click());
    await act(async () => {});

    expect(payButton().textContent).toContain("Processing Order");
    expect(payButton().getAttribute("aria-disabled")).toBe("true");

    // Let A finish so the deferred promise settles before teardown.
    await act(async () =>
      releaseValidate({
        success: true,
        data: { valid: false, issues: [{ message: "stop here" }] },
      }),
    );
    await act(async () => {});
  });
});
