/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const UID = "cust_pay_recheck_ui";
const INTERNAL_ID = "ord_internal_pay_recheck";
const GATEWAY_ID = "order_rzp_pay_recheck";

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
    pending: null as Record<string, unknown> | null,
    verifyPayment: vi.fn(),
    createPaymentOrder: vi.fn(),
    initializeRazorpay: vi.fn(async () => {}),
    openCheckout: vi.fn(),
    recheckPaymentStatus: vi.fn(),
    handlers: null as {
      onSuccess: (r: Record<string, unknown>) => void;
      onFailure: (e: { code: string; description?: string }) => void;
      onCancel: () => void;
      onBridgeStalled?: () => void;
    } | null,
    finalizePaidOrder: vi.fn(),
    getOrder: vi.fn(),
    clearPendingGatewayResult: vi.fn(),
    persistPendingGatewayResult: vi.fn(),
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
      store: { supports?: { delivery?: boolean } } | null,
      mode: string | null,
    ) => (!store || !mode ? false : mode === "delivery" ? !!store.supports?.delivery : true),
  };
});
vi.mock("@/features/auth/state/authStore", () => {
  const authState = {
    user: { id: "cust_pay_recheck_ui", name: "Test Customer", phone: "+910000000000" },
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
    pendingCashAttempt: () => null,
    createOnlineDraft: vi.fn(),
    finalizePaidOrder: fixture.finalizePaidOrder,
    getOrder: fixture.getOrder,
    markPaymentFailed: vi.fn(),
  },
}));
vi.mock("@/features/payments", async () => {
  const { usePaymentStore } = await vi.importActual<
    typeof import("@/features/payments/state/paymentStore")
  >("@/features/payments/state/paymentStore");
  return {
    usePaymentStore,
    paymentRepository: {
      validateForPayment: vi.fn(async () => ({ success: true, data: { valid: true, issues: [] } })),
      createPaymentOrder: fixture.createPaymentOrder,
      verifyPayment: fixture.verifyPayment,
      loadPendingGatewayResult: () => fixture.pending,
      clearPendingGatewayResult: fixture.clearPendingGatewayResult,
      persistPendingGatewayResult: fixture.persistPendingGatewayResult,
      cancelPayment: vi.fn(),
    },
    razorpayAdapter: { initialize: fixture.initializeRazorpay, openCheckout: fixture.openCheckout },
    PaymentMethodList: () => null,
    SecurePaymentBadge: () => null,
    RazorpayModalHandler: () => null,
  };
});
vi.mock("@/features/payments/services/paymentsService", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/features/payments/services/paymentsService")>();
  return {
    ...actual,
    paymentsService: {
      ...actual.paymentsService,
      recheckPaymentStatus: fixture.recheckPaymentStatus,
    },
  };
});
vi.mock("@/features/payments/utils/gatewayTabLock", () => ({
  acquireGatewayTabLock: vi.fn(async () => ({ release: vi.fn() })),
  gatewayTabLockKey: vi.fn(() => "pay-lock-key"),
  hasGatewayTabLockSupport: () => true,
}));

import { usePaymentStore, loadPaymentReconciliation } from "@/features/payments/state/paymentStore";
import { Route as PaymentRoute } from "./payment";

const PaymentPage = (PaymentRoute as unknown as { options: { component: React.ComponentType } })
  .options.component;

const pendingDoc = () => ({
  success: true,
  data: {
    id: INTERNAL_ID,
    payment: { status: "pending", transactionId: null },
    reconciliation: null,
  },
});

const failedDoc = () => ({
  success: true,
  data: {
    id: INTERNAL_ID,
    payment: { status: "failed", transactionId: null },
    reconciliation: null,
  },
});

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  usePaymentStore.getState().reset();
  fixture.cartState.lines = [
    {
      lineId: "l1",
      productId: "p1",
      storeId: "store-A",
      name: "Test Burger",
      quantity: 1,
      unitPrice: 199,
      modifiers: [],
      availability: "available" as const,
    },
  ];
  fixture.pending = null;
  fixture.handlers = null;
  fixture.createPaymentOrder.mockImplementation(async () => {
    usePaymentStore.getState().setInternalOrderId(INTERNAL_ID);
    usePaymentStore.getState().setGatewayOrderId(GATEWAY_ID);
    return {
      success: true as const,
      data: {
        orderId: GATEWAY_ID,
        razorpayOrderId: GATEWAY_ID,
        keyId: "rzp_test_key",
        amount: 199,
        amountPaise: 19900,
        currency: "INR" as const,
        receipt: "rcpt_pay_recheck",
      },
    };
  });
  fixture.openCheckout.mockImplementation(
    async (handlers: NonNullable<typeof fixture.handlers>) => {
      fixture.handlers = handlers;
    },
  );
  fixture.getOrder.mockResolvedValue(pendingDoc());
  fixture.recheckPaymentStatus.mockResolvedValue({
    success: true,
    data: { outcome: "pending", orderId: INTERNAL_ID },
  });
  fixture.verifyPayment.mockResolvedValue({
    success: true,
    data: {
      verified: true,
      confirmedOrderId: INTERNAL_ID,
      razorpayOrderId: GATEWAY_ID,
      paymentId: "pay_late_pay_route",
    },
  });
  fixture.finalizePaidOrder.mockResolvedValue({ success: true, data: { id: INTERNAL_ID } });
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

function checkStatusButton(): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll("[data-recovery-reason] button")).find((b) =>
    /check payment status/i.test(b.textContent ?? ""),
  ) as HTMLButtonElement | undefined;
}

async function flush() {
  await act(async () => {});
  await act(async () => {});
}

describe("/payment pre-modal SDK_LOAD_FAILED + server payment recheck", () => {
  it("SDK_LOAD_FAILED leaves reconciliationPending false, retryable true, and Pay CTA unblocked", async () => {
    fixture.openCheckout.mockImplementation(
      async (handlers: NonNullable<typeof fixture.handlers>) => {
        handlers.onFailure({
          code: "SDK_LOAD_FAILED",
          description: "Could not load Razorpay Checkout.",
        });
      },
    );
    await mount();
    await act(async () => payButton().click());
    await flush();

    const store = usePaymentStore.getState();
    expect(store.status).toBe("failed");
    expect(store.reconciliationPending).toBe(false);
    expect(store.failure).toMatchObject({
      code: "SDK_LOAD_FAILED",
      retryable: true,
      message: "Checkout could not load — check your connection and tap Pay to try again.",
    });
    expect(loadPaymentReconciliation(UID)).toBeNull();
    expect(fixture.recheckPaymentStatus).not.toHaveBeenCalled();
    expect(payButton().getAttribute("aria-disabled")).not.toBe("true");
  });

  it("SDK_LOAD_FAILED never clears an OLDER durable reconciliation record", async () => {
    const { persistPaymentReconciliation } = await import("@/features/payments/state/paymentStore");
    fixture.openCheckout.mockImplementation(
      async (handlers: NonNullable<typeof fixture.handlers>) => {
        persistPaymentReconciliation(UID, {
          internalOrderId: "ord_older_pay",
          gatewayOrderId: "order_older_pay_gw",
          reason: "PAYMENT_SYNC_PENDING",
        });
        handlers.onFailure({ code: "SDK_LOAD_FAILED" });
      },
    );
    await mount();
    await act(async () => payButton().click());
    await flush();

    expect(loadPaymentReconciliation(UID)?.internalOrderId).toBe("ord_older_pay");
    expect(usePaymentStore.getState().reconciliationPending).toBe(true);
  });

  it("USER_CANCELLED dismissal runs server recheck and unlocks retry once server proves uncaptured", async () => {
    let reads = 0;
    fixture.getOrder.mockImplementation(async () => {
      reads += 1;
      return reads === 1 ? pendingDoc() : failedDoc();
    });
    fixture.recheckPaymentStatus.mockResolvedValue({
      success: true,
      data: { outcome: "uncaptured", orderId: INTERNAL_ID },
    });

    await mount();
    await act(async () => payButton().click());
    await flush();
    await act(async () => fixture.handlers!.onCancel());
    await flush();

    expect(fixture.recheckPaymentStatus).toHaveBeenCalledWith({ orderId: INTERNAL_ID });
    expect(fixture.recheckPaymentStatus).not.toHaveBeenCalledWith({ orderId: GATEWAY_ID });
    expect(loadPaymentReconciliation(UID)).toBeNull();
    expect(usePaymentStore.getState().reconciliationPending).toBe(false);
    expect(usePaymentStore.getState().failure?.retryable).toBe(true);
  });

  it("onBridgeStalled surfaces recovery panel + manual Check and still verifies a late signature", async () => {
    await mount();
    await act(async () => payButton().click());
    await flush();
    expect(fixture.handlers).not.toBeNull();

    await act(async () => fixture.handlers!.onBridgeStalled!());
    await flush();
    await flush();

    expect(container.querySelector("[data-recovery-reason]")).not.toBeNull();
    expect(checkStatusButton()).toBeDefined();
    expect(usePaymentStore.getState().reconciliationPending).toBe(true);

    // Late genuine gateway callback with signature must STILL verify + finalize.
    await act(async () => {
      fixture.handlers!.onSuccess({
        orderId: GATEWAY_ID,
        paymentId: "pay_late_pay_route",
        signature: "sig_late_valid_payment_route",
        method: "online",
      });
    });
    await flush();

    expect(fixture.verifyPayment).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentId: "pay_late_pay_route",
        signature: "sig_late_valid_payment_route",
      }),
    );
    expect(fixture.finalizePaidOrder).toHaveBeenCalledTimes(1);
    expect(usePaymentStore.getState().reconciliationPending).toBe(false);
    expect(usePaymentStore.getState().status).toBe("success");
  });

  it("manual Check payment status re-runs server recheck when a stall stays pending", async () => {
    await mount();
    await act(async () => payButton().click());
    await flush();
    await act(async () => fixture.handlers!.onBridgeStalled!());
    await flush();
    await flush();

    expect(checkStatusButton()).toBeDefined();
    expect(loadPaymentReconciliation(UID)).not.toBeNull();

    fixture.recheckPaymentStatus.mockResolvedValue({
      success: true,
      data: { outcome: "uncaptured", orderId: INTERNAL_ID },
    });
    fixture.getOrder.mockResolvedValue(failedDoc());

    await act(async () => checkStatusButton()!.click());
    await flush();

    expect(loadPaymentReconciliation(UID)).toBeNull();
    expect(usePaymentStore.getState().reconciliationPending).toBe(false);
    expect(usePaymentStore.getState().failure?.retryable).toBe(true);
    expect(payButton().getAttribute("aria-disabled")).not.toBe("true");
  });

  it("OS tab kill (burg.rzp.openModal) on /payment promotes reconciliation and unlocks on server-proven non-capture", async () => {
    sessionStorage.setItem(
      "burg.rzp.openModal",
      JSON.stringify({
        gatewayOrderId: GATEWAY_ID,
        at: Date.now() - 2_000,
        internalOrderId: INTERNAL_ID,
        uid: UID,
      }),
    );
    let reads = 0;
    fixture.getOrder.mockImplementation(async () => {
      reads += 1;
      return reads === 1 ? pendingDoc() : failedDoc();
    });
    fixture.recheckPaymentStatus.mockResolvedValue({
      success: true,
      data: { outcome: "uncaptured", orderId: INTERNAL_ID },
    });

    await mount();
    await flush();

    expect(sessionStorage.getItem("burg.rzp.openModal")).toBeNull();
    expect(fixture.recheckPaymentStatus).toHaveBeenCalledWith({ orderId: INTERNAL_ID });
    expect(usePaymentStore.getState().reconciliationPending).toBe(false);
    expect(usePaymentStore.getState().failure?.retryable).toBe(true);
  });

  it("consumes Razorpay UPI/mobile redirect params on /payment, verifies, finalizes, and keeps basket guard", async () => {
    window.history.replaceState(
      null,
      "",
      `/payment?razorpay_payment_id=pay_upi_ret&razorpay_order_id=${GATEWAY_ID}&razorpay_signature=sig_upi_ret`,
    );

    await mount();
    await flush();

    expect(window.location.search).toBe("");
    expect(fixture.verifyPayment).toHaveBeenCalledWith(
      expect.objectContaining({
        orderId: GATEWAY_ID,
        paymentId: "pay_upi_ret",
        signature: "sig_upi_ret",
      }),
    );
    expect(fixture.finalizePaidOrder).toHaveBeenCalledWith(
      expect.objectContaining({ transactionId: "pay_upi_ret" }),
    );
    expect(usePaymentStore.getState().status).toBe("success");
    window.history.replaceState(null, "", "/");
  });
});
