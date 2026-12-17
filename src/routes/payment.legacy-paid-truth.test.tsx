/**
 * Legacy no-gateway-proof recovery (reload after the persisted gateway proof
 * is gone): the durable do-not-pay guard may only be released by a SERVER-PAID
 * order.
 *
 * Pre-fix, the route released the guard only when the nested
 * `payment.status === "paid"` — a field the client placement draft writes. A
 * hand-edited local document could therefore clear the guard while the gateway
 * outcome was still unknown, and a real server-paid order the webhook stamped
 * `paymentStatus: "completed"` (with the nested block still `pending`) kept the
 * guard up forever with no in-app way out.
 *
 * The real route is mounted; only the network-facing repositories are faked, so
 * these assert the recovery decision rather than source text.
 *
 * @vitest-environment jsdom
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const UID = "cust_legacy";

const fixture = vi.hoisted(() => {
  const cartState = { lines: [] as Array<Record<string, unknown>>, promo: null };
  return {
    cartState,
    verifyPayment: vi.fn(),
    finalizePaidOrder: vi.fn(),
    getOrder: vi.fn(),
    clearPendingGatewayResult: vi.fn(),
    cartClear: vi.fn(async () => ({})),
    calculateTotals: vi.fn(async () => ({
      success: true as const,
      data: {
        subtotal: 0,
        itemDiscount: 0,
        promoDiscount: 0,
        taxes: 0,
        cgst: 0,
        sgst: 0,
        gstRate: 0.05,
        deliveryFee: 0,
        packingFee: 0,
        grandTotal: 0,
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
    user: { id: "cust_legacy", name: "Test Customer", phone: "+910000000000" },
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
  PaymentRecoveryPanel: () => null,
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
      createPaymentOrder: vi.fn(),
      verifyPayment: fixture.verifyPayment,
      // No persisted gateway proof: this is the legacy lane under test.
      loadPendingGatewayResult: () => null,
      clearPendingGatewayResult: fixture.clearPendingGatewayResult,
      persistPendingGatewayResult: vi.fn(),
      cancelPayment: vi.fn(),
    },
    razorpayAdapter: { initialize: vi.fn(async () => {}), openCheckout: vi.fn() },
    PaymentMethodList: () => null,
    SecurePaymentBadge: () => null,
    RazorpayModalHandler: () => null,
  };
});

import { Route as PaymentRoute } from "./payment";
import {
  usePaymentStore,
  persistPaymentReconciliation,
  loadPaymentReconciliation,
} from "@/features/payments/state/paymentStore";

const PaymentPage = (PaymentRoute as unknown as { options: { component: React.ComponentType } })
  .options.component;

let container: HTMLDivElement;
let root: Root;

function seedLegacyRecord() {
  persistPaymentReconciliation(UID, {
    internalOrderId: "ord_legacy",
    gatewayOrderId: "order_rzp_legacy",
    reason: "PAYMENT_SYNC_PENDING",
    basketHash: null,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  usePaymentStore.getState().reset();
  fixture.cartState.lines = [];
  fixture.clearPendingGatewayResult.mockImplementation(() => {});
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

describe("legacy recovery — server-paid truth releases the guard", () => {
  it("clears the guard and opens the confirmation for a webhook-completed order", async () => {
    seedLegacyRecord();
    // The server's webhook stamps the ORDER-LEVEL status; the nested block is
    // still the placement draft's "pending".
    fixture.getOrder.mockResolvedValue({
      success: true,
      data: {
        id: "ord_legacy",
        paymentStatus: "completed",
        payment: { status: "pending", transactionId: "pay_legacy" },
        reconciliation: null,
      },
    });

    await mount();

    expect(loadPaymentReconciliation(UID)).toBeNull();
    expect(fixture.clearPendingGatewayResult).toHaveBeenCalledWith(UID);
    expect(fixture.cartClear).toHaveBeenCalled();
    expect(fixture.navigate).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "/order-confirmation/$orderId",
        params: { orderId: "ord_legacy" },
      }),
    );
    expect(usePaymentStore.getState().reconciliationPending).toBe(false);
  });

  it("accepts an order-level completed marker with a captured amount", async () => {
    seedLegacyRecord();
    fixture.getOrder.mockResolvedValue({
      success: true,
      data: {
        id: "ord_legacy",
        paymentStatus: "captured",
        capturedAmountPaise: 25900,
        payment: { status: "pending" },
        reconciliation: null,
      },
    });

    await mount();

    expect(loadPaymentReconciliation(UID)).toBeNull();
    expect(fixture.navigate).toHaveBeenCalledWith(
      expect.objectContaining({ to: "/order-confirmation/$orderId" }),
    );
  });

  it("keeps the guard for a bare client-written nested payment.status 'paid'", async () => {
    seedLegacyRecord();
    // Only the nested block claims paid; no order-level marker, no captured
    // amount — the placement draft can write this field.
    fixture.getOrder.mockResolvedValue({
      success: true,
      data: {
        id: "ord_legacy",
        payment: { status: "paid" },
        reconciliation: null,
      },
    });

    await mount();

    const marker = loadPaymentReconciliation(UID);
    expect(marker?.internalOrderId).toBe("ord_legacy");
    expect(usePaymentStore.getState().reconciliationPending).toBe(true);
    expect(fixture.cartClear).not.toHaveBeenCalled();
    expect(fixture.navigate).not.toHaveBeenCalled();
  });
});
