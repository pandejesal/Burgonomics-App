/**
 * Reload recheck regression: when the reload path finalizes a paid order
 * but the LIVE CART still holds that paid basket, the durable guard must
 * survive (scoped to the finalized order + basket hash) — clearing it on
 * "cart is non-empty" let a reload or /checkout re-offer the same basket
 * for a second charge.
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
    searchOrderId: null as string | null,
    toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
  };
});

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: (path: string) => (opts: Record<string, unknown>) => ({
    ...opts,
    options: opts,
    _$path: path,
    // Resume coverage: flipping fixture.searchOrderId mounts the SAME route as
    // `/payment?orderId=...`, where the order document (not the cart) is billed.
    useSearch: () => (fixture.searchOrderId ? { orderId: fixture.searchOrderId } : {}),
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
      loadPendingGatewayResult: () => fixture.pending,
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
  computeBasketHash,
} from "@/features/payments/state/paymentStore";

const PaymentPage = (PaymentRoute as unknown as { options: { component: React.ComponentType } })
  .options.component;

let container: HTMLDivElement;
let root: Root;

function seedPendingAndRecon() {
  const basketHash = computeBasketHash(fixture.cartState.lines, null);
  fixture.pending = {
    orderId: "order_rzp_1",
    paymentId: "pay_1",
    signature: "sig_1",
    method: "online",
    internalOrderId: "ord_paid",
    basketHash,
    createdAt: Date.now(),
  };
  persistPaymentReconciliation(UID, {
    internalOrderId: "ord_paid",
    gatewayOrderId: "order_rzp_1",
    reason: "PAYMENT_SYNC_PENDING",
    basketHash,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  fixture.searchOrderId = null;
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
  fixture.getOrder.mockResolvedValue({
    success: true,
    data: {
      id: "ord_paid",
      // Server-owned paid truth: the webhook stamps the order-level status;
      // the nested block is the placement draft's own label.
      paymentStatus: "completed",
      payment: { status: "paid", transactionId: "pay_1" },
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

describe("payment reload recheck — paid basket still in cart", () => {
  it("keeps the durable do-not-pay marker and blocks PAY after reload", async () => {
    seedPendingAndRecon();
    await mount();

    expect(fixture.finalizePaidOrder).toHaveBeenCalledTimes(1);
    // Marker survives, scoped to the finalized order + paid basket hash.
    const marker = loadPaymentReconciliation(UID);
    expect(marker?.finalizedOrderId).toBe("ord_paid");
    expect(marker?.basketHash).toBe(computeBasketHash(fixture.cartState.lines, null));
    // Cart untouched, no confirmation navigation.
    expect(fixture.cartClear).not.toHaveBeenCalled();
    expect(container.textContent).toContain("already paid");
    expect(container.textContent).toContain("cannot be paid again");

    // Simulate a reload: fresh root, gateway proof already spent. The
    // durable marker alone must keep blocking via the server-order path.
    await act(async () => root.unmount());
    container.remove();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await mount();

    expect(loadPaymentReconciliation(UID)?.finalizedOrderId).toBe("ord_paid");
    expect(container.textContent).toContain("cannot be paid again");
    expect(usePaymentStore.getState().reconciliationPending).toBe(true);
  });

  it("releases the guard when the live cart is a different basket", async () => {
    seedPendingAndRecon();
    fixture.cartState.lines = [{ ...fixture.paidLine, productId: "p2", lineId: "l2" }];
    await mount();

    expect(fixture.finalizePaidOrder).toHaveBeenCalledTimes(1);
    expect(loadPaymentReconciliation(UID)).toBeNull();
    expect(fixture.clearPendingGatewayResult).toHaveBeenCalledWith(UID);
    expect(fixture.cartClear).not.toHaveBeenCalled();
  });

  it("keeps the gateway payment id in the durable recovery record when the recheck cannot confirm", async () => {
    seedPendingAndRecon();
    // Gateway says "not proven" and the order is still unpaid: the page keeps
    // the recovery guard. The durable record must carry the payment reference,
    // or support has no id for a charge the customer may already have paid once
    // the in-memory proof is gone.
    fixture.verifyPayment.mockResolvedValue({
      success: true,
      data: { verified: false, confirmedOrderId: null, paymentId: "pay_1" },
    });
    fixture.getOrder.mockResolvedValue({
      success: true,
      data: {
        id: "ord_paid",
        paymentStatus: "pending",
        payment: { status: "pending" },
        reconciliation: null,
      },
    });

    await mount();

    const record = loadPaymentReconciliation(UID);
    expect(record?.reason).toBe("PAYMENT_SYNC_PENDING");
    expect(record?.paymentId).toBe("pay_1");
  });

  it("a resumed order's paid recheck never marks the live cart as the paid basket", async () => {
    // `/payment?orderId=...` bills the ORDER DOCUMENT. The cart is an unrelated
    // basket, so stamping its hash as "the paid basket" blocked that cart and
    // told the customer it held the paid one.
    fixture.searchOrderId = "ord_paid";
    seedPendingAndRecon();

    await mount();

    expect(fixture.finalizePaidOrder).toHaveBeenCalledTimes(1);
    // The pending-gateway recheck ran (it spends the proof before deciding).
    expect(fixture.clearPendingGatewayResult).toHaveBeenCalledWith(UID);
    // The unrelated cart keeps no do-not-pay marker for the resumed payment.
    expect(loadPaymentReconciliation(UID)).toBeNull();
    expect(usePaymentStore.getState().reconciliationPending).toBe(false);
    expect(fixture.cartClear).not.toHaveBeenCalled();
    expect(container.textContent).toContain("already paid");
    expect(container.textContent).not.toContain("Your cart still holds that basket");
  });
});
