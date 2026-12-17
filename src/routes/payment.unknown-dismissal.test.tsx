/**
 * Unknown-dismissal regression: Razorpay's modal dismissed with NO success
 * callback seen leaves capture UNKNOWN (the callback may have been lost
 * after money moved). The dismissal must persist a durable uid-scoped
 * do-not-pay record synchronously, so a reload (resetPayment + hydrate) or
 * a /checkout re-entry cannot start a second gateway order for the same
 * cart. The record clears ONLY when the server order proves non-capture
 * (payment failed + no transaction id + no reconciliation marker); a paid
 * or unreadable order keeps it.
 */
/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const UID = "cust_a";

const fixture = vi.hoisted(() => {
  const paidLine = {
    lineId: "l1",
    productId: "p1",
    storeId: "store-A",
    name: "Test Burger",
    quantity: 1,
    unitPrice: 199,
    modifiers: [],
    availability: "available" as const,
  };
  const cartState = { lines: [paidLine], promo: null };
  return {
    cartState,
    paidLine,
    pending: null as {
      orderId: string;
      paymentId: string;
      signature: string;
      method: string;
      internalOrderId: string | null;
      basketHash: string | null;
      createdAt: number;
    } | null,
    verifyPayment: vi.fn(),
    createPaymentOrder: vi.fn(),
    initializeRazorpay: vi.fn(async () => {}),
    openCheckout: vi.fn(),
    handlers: null as {
      onSuccess: (r: Record<string, unknown>) => void;
      onFailure: (e: unknown) => void;
      onCancel: () => void;
    } | null,
    finalizePaidOrder: vi.fn(),
    getOrder: vi.fn(),
    clearPendingGatewayResult: vi.fn(),
    cartClear: vi.fn(async () => ({})),
    calculateTotals: vi.fn(async () => ({
      success: true as const,
      data: {
        subtotal: 199,
        itemDiscount: 0,
        promoDiscount: 0,
        taxes: 0,
        cgst: 0,
        sgst: 0,
        gstRate: 0.05,
        deliveryFee: 0,
        packingFee: 0,
        grandTotal: 199,
        currency: "INR" as const,
      },
    })),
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
  const checkoutState = {
    orderNotes: "",
    deliveryInstructions: "",
    pickupInstructions: "",
    diningNotes: "",
  };
  return {
    useCheckoutStore: Object.assign(
      (select: (s: typeof checkoutState) => unknown) => select(checkoutState),
      { getState: () => ({ ...checkoutState, checkoutFees: readyFees, reset: vi.fn() }) },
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
      if (mode === "dinein") return false;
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
    pendingCashAttempt: () => null,
    createOnlineDraft: vi.fn(),
    finalizePaidOrder: fixture.finalizePaidOrder,
    getOrder: fixture.getOrder,
    markPaymentFailed: vi.fn(),
  },
}));
vi.mock("@/features/payments/components/PaymentRecoveryPanel", () => ({
  PaymentRecoveryPanel: ({
    reason,
    onCheckPaymentStatus,
    checkingPaymentStatus,
  }: {
    reason: string;
    onCheckPaymentStatus?: () => void;
    checkingPaymentStatus?: boolean;
  }) => (
    <div data-testid="recovery-panel">
      {`recovery:${reason}`}
      {onCheckPaymentStatus ? (
        <button
          type="button"
          data-recovery-action
          disabled={checkingPaymentStatus}
          onClick={onCheckPaymentStatus}
        >
          Check payment status
        </button>
      ) : null}
    </div>
  ),
}));
vi.mock("@/features/payments", async () => {
  const { usePaymentStore } = await vi.importActual<
    typeof import("@/features/payments/state/paymentStore")
  >("@/features/payments/state/paymentStore");
  return {
    usePaymentStore,
    paymentRepository: {
      validateForPayment: vi.fn(async () => ({
        success: true,
        data: { valid: true, issues: [] },
      })),
      createPaymentOrder: fixture.createPaymentOrder,
      verifyPayment: fixture.verifyPayment,
      loadPendingGatewayResult: () => fixture.pending,
      clearPendingGatewayResult: fixture.clearPendingGatewayResult,
      persistPendingGatewayResult: vi.fn(),
      cancelPayment: vi.fn(),
    },
    razorpayAdapter: { initialize: fixture.initializeRazorpay, openCheckout: fixture.openCheckout },
    PaymentMethodList: () => null,
    SecurePaymentBadge: () => null,
    RazorpayModalHandler: () => null,
  };
});

import { Route as PaymentRoute } from "./payment";
import {
  usePaymentStore,
  loadPaymentReconciliation,
  computeBasketHash,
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
  fixture.cartState.lines = [fixture.paidLine];
  fixture.pending = null;
  fixture.verifyPayment.mockResolvedValue({
    success: true,
    data: {
      verified: true,
      confirmedOrderId: "ord_paid",
      razorpayOrderId: "order_rzp_1",
      paymentId: "pay_1",
    },
  });
  fixture.finalizePaidOrder.mockResolvedValue({ success: true, data: { id: "ord_paid" } });
  fixture.handlers = null;
  fixture.createPaymentOrder.mockImplementation(async () => {
    usePaymentStore.getState().setInternalOrderId("ord_unknown_1");
    usePaymentStore.getState().setGatewayOrderId("order_rzp_unknown");
    return {
      success: true as const,
      data: {
        orderId: "order_rzp_unknown",
        razorpayOrderId: "order_rzp_unknown",
        keyId: "rzp_test_key",
        amount: 199,
        amountPaise: 19900,
        currency: "INR" as const,
        receipt: "rcpt_unknown_1",
      },
    };
  });
  fixture.openCheckout.mockImplementation(
    async (handlers: NonNullable<typeof fixture.handlers>) => {
      fixture.handlers = handlers;
    },
  );
  // Default server view: unreadable outcome — NOT proven uncaptured.
  fixture.getOrder.mockResolvedValue({
    success: true,
    data: {
      id: "ord_unknown_1",
      payment: { status: "pending", transactionId: null },
      reconciliation: null,
    },
  });
  fixture.clearPendingGatewayResult.mockImplementation(() => {
    fixture.pending = null;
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
}

function payButton(): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll("button")).find((b) =>
    /Pay Online|Retry checkout/.test(b.textContent ?? ""),
  );
  expect(button, "pay CTA must render").toBeDefined();
  return button as HTMLButtonElement;
}

async function remount() {
  await act(async () => root.unmount());
  container.remove();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await mount();
}

/** Drive the real pay flow to the gateway, then dismiss with no callback. */
async function dismissGatewayModalUnknown() {
  const opensBefore = fixture.openCheckout.mock.calls.length;
  await mount();
  await act(async () => payButton().click());
  await act(async () => {});
  await act(async () => {});
  expect(fixture.openCheckout.mock.calls.length).toBe(opensBefore + 1);
  expect(fixture.handlers).not.toBeNull();
  await act(async () => {
    fixture.handlers!.onCancel();
  });
  await act(async () => {});
  await act(async () => {});
}

describe("unknown Razorpay dismissal persists a durable do-not-pay record", () => {
  it("persists uid-scoped record + recovery panel at dismissal; reload keeps blocking when the server order is unreadable", async () => {
    fixture.getOrder.mockRejectedValue(new Error("order read unavailable"));
    await dismissGatewayModalUnknown();

    // Durable record written synchronously at dismissal (server check
    // could not prove anything: the read threw).
    const marker = loadPaymentReconciliation(UID);
    expect(marker?.internalOrderId).toBe("ord_unknown_1");
    expect(marker?.gatewayOrderId).toBe("order_rzp_unknown");
    expect(marker?.reason).toBe("PAYMENT_SYNC_PENDING");
    expect(marker?.basketHash).toBe(computeBasketHash(fixture.cartState.lines, null));
    expect(usePaymentStore.getState().reconciliationPending).toBe(true);
    expect(usePaymentStore.getState().failure?.retryable).toBe(false);
    expect(container.textContent).toContain("recovery:PAYMENT_SYNC_PENDING");

    // Reload: resetPayment + hydrate must find the record and keep PAY
    // blocked — no second gateway order for the same cart.
    fixture.createPaymentOrder.mockClear();
    await remount();
    expect(loadPaymentReconciliation(UID)?.internalOrderId).toBe("ord_unknown_1");
    expect(usePaymentStore.getState().reconciliationPending).toBe(true);
    expect(container.textContent).toContain("recovery:PAYMENT_SYNC_PENDING");
    expect(fixture.createPaymentOrder).not.toHaveBeenCalled();
  });

  it("keeps the record on reload when the server order is paid", async () => {
    await dismissGatewayModalUnknown();
    expect(loadPaymentReconciliation(UID)).not.toBeNull();

    // Server now proves the money moved (webhook stamped the order-level
    // completed status; no recon marker, cart still holds the basket): record
    // must survive, re-scoped. The nested block stays the placement draft's
    // "paid" — the server-owned order-level marker is what proves capture.
    fixture.getOrder.mockResolvedValue({
      success: true,
      data: {
        id: "ord_unknown_1",
        paymentStatus: "completed",
        payment: { status: "paid", transactionId: "pay_unknown_1" },
        reconciliation: null,
      },
    });
    fixture.createPaymentOrder.mockClear();
    await remount();
    expect(loadPaymentReconciliation(UID)?.finalizedOrderId).toBe("ord_unknown_1");
    expect(usePaymentStore.getState().reconciliationPending).toBe(true);
    expect(fixture.createPaymentOrder).not.toHaveBeenCalled();
  });

  it("clears the record only on proven non-capture, at dismissal and on reload", async () => {
    // Same proven shape the dismissal server-check accepts.
    fixture.getOrder.mockResolvedValue({
      success: true,
      data: {
        id: "ord_unknown_1",
        payment: { status: "failed", transactionId: null },
        reconciliation: null,
      },
    });
    await dismissGatewayModalUnknown();
    expect(loadPaymentReconciliation(UID)).toBeNull();
    expect(usePaymentStore.getState().reconciliationPending).toBe(false);
    expect(usePaymentStore.getState().failure?.retryable).toBe(true);

    // Re-dismiss, then prove non-capture on the RELOAD recheck instead:
    // the record written at dismissal is released there too.
    fixture.createPaymentOrder.mockClear();
    // Fresh attempt is allowed now (record cleared above): pay again.
    await act(async () => root.unmount());
    container.remove();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    // Dismiss while the server order is still unprovable (pending): the
    // dismissal check keeps the record; only the reload recheck below
    // gets the proven-failed read.
    fixture.getOrder.mockResolvedValue({
      success: true,
      data: {
        id: "ord_unknown_1",
        payment: { status: "pending", transactionId: null },
        reconciliation: null,
      },
    });
    await dismissGatewayModalUnknown();
    expect(loadPaymentReconciliation(UID)).not.toBeNull();
    fixture.getOrder.mockResolvedValue({
      success: true,
      data: {
        id: "ord_unknown_1",
        payment: { status: "failed", transactionId: null },
        reconciliation: null,
      },
    });
    await remount();
    expect(loadPaymentReconciliation(UID)).toBeNull();
    expect(usePaymentStore.getState().reconciliationPending).toBe(false);
  });

  it("releases on the expiry sweep's terminal-unpaid shape", async () => {
    fixture.getOrder.mockResolvedValue({
      success: true,
      data: {
        id: "ord_unknown_1",
        status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
        payment: { status: "pending" },
        reconciliation: null,
      },
    });
    await dismissGatewayModalUnknown();

    expect(loadPaymentReconciliation(UID)).toBeNull();
    expect(usePaymentStore.getState().reconciliationPending).toBe(false);
    expect(usePaymentStore.getState().failure?.retryable).toBe(true);
  });

  it("keeps the record when a terminal order's payment is authorized", async () => {
    fixture.getOrder.mockResolvedValue({
      success: true,
      data: {
        id: "ord_unknown_1",
        status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
        payment: { status: "authorized" },
        reconciliation: null,
      },
    });
    await dismissGatewayModalUnknown();

    expect(loadPaymentReconciliation(UID)).not.toBeNull();
    expect(usePaymentStore.getState().reconciliationPending).toBe(true);
  });

  it("keeps the record when a terminal order carries a transaction id", async () => {
    fixture.getOrder.mockResolvedValue({
      success: true,
      data: {
        id: "ord_unknown_1",
        status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
        payment: { status: "pending", transactionId: "pay_late" },
        reconciliation: null,
      },
    });
    await dismissGatewayModalUnknown();

    expect(loadPaymentReconciliation(UID)).not.toBeNull();
    expect(usePaymentStore.getState().reconciliationPending).toBe(true);
  });

  it("the recovery panel action re-runs the server check and releases", async () => {
    // Dismissal while the order is still live: nothing is proven, guard held.
    fixture.getOrder.mockResolvedValue({
      success: true,
      data: {
        id: "ord_unknown_1",
        status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
        payment: { status: "pending" },
        reconciliation: null,
      },
    });
    await dismissGatewayModalUnknown();
    expect(loadPaymentReconciliation(UID)).not.toBeNull();

    // The sweep has cancelled the unpaid order; the panel action re-reads it.
    fixture.getOrder.mockResolvedValue({
      success: true,
      data: {
        id: "ord_unknown_1",
        status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
        payment: { status: "pending" },
        reconciliation: null,
      },
    });
    const action = document.querySelector("[data-recovery-action]") as HTMLButtonElement | null;
    expect(action).not.toBeNull();
    const callsBefore = fixture.getOrder.mock.calls.length;
    await act(async () => action!.click());
    await act(async () => {});
    await act(async () => {});

    expect(fixture.getOrder.mock.calls.length).toBe(callsBefore + 1);
    expect(loadPaymentReconciliation(UID)).toBeNull();
    expect(usePaymentStore.getState().reconciliationPending).toBe(false);
  });
});
