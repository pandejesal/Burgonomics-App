/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const UID = "cust_recheck_ui";

const fixture = vi.hoisted(() => {
  const lines = [{ lineId: "l1", name: "Test Burger", quantity: 1, unitPrice: 199 }];
  const cartState = { lines, promo: null, priceLockExpiresAt: null };
  return {
    lines,
    cartState,
    auth: { uid: "cust_recheck_ui", epoch: 0 },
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
    initializeRazorpay: vi.fn(async () => {}),
    openCheckout: vi.fn(),
    recheckPaymentStatus: vi.fn(),
    handlers: null as {
      onSuccess: (r: Record<string, unknown>) => Promise<void> | void;
      onFailure: (e: { code: string; description?: string }) => void;
      onCancel: () => void;
      onBridgeStalled?: () => void;
    } | null,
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
    fulfillment: "delivery",
    setFulfillment: vi.fn(),
  };
  return {
    useStoreSelection: Object.assign((select: (s: typeof state) => unknown) => select(state), {
      getState: () => state,
    }),
    storeSupportsFulfillment: (
      store: { supports?: { delivery?: boolean } } | null,
      mode: string | null,
    ) => (!store || !mode ? false : mode === "delivery" ? store.supports?.delivery === true : true),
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
    id: "addr_recheck",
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
  return {
    usePaymentStore,
    paymentRepository: {
      createPaymentOrder: fixture.createPaymentOrder,
      verifyPayment: fixture.verifyPayment,
      validateForPayment: vi.fn(async () => ({ success: true, data: { valid: true, issues: [] } })),
      cancelPayment: vi.fn(async () => ({ success: true })),
      loadPendingGatewayResult: vi.fn(() => null),
      clearPendingGatewayResult: vi.fn(),
      persistPendingGatewayResult: vi.fn(),
    },
    razorpayAdapter: {
      initialize: fixture.initializeRazorpay,
      openCheckout: fixture.openCheckout,
    },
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
  gatewayTabLockKey: vi.fn(() => "lock-key"),
  hasGatewayTabLockSupport: () => true,
}));
vi.mock("@/features/payments/utils/paymentVerifyClaim", () => ({
  acquirePaymentVerifyClaim: vi.fn(async () => ({
    status: "acquired",
    claim: { release: vi.fn() },
  })),
  PAYMENT_VERIFY_WAIT_MS: 1000,
}));
vi.mock("@/features/checkout/services/checkoutQuote", () => ({
  quoteCheckoutFees: vi.fn(async () => ({ status: "ready" })),
}));

import { useCheckoutStore } from "@/features/checkout";
import {
  loadPaymentReconciliation,
  persistPaymentReconciliation,
  usePaymentStore,
} from "@/features/payments/state/paymentStore";
import { Route as CheckoutRoute } from "./checkout";

const CheckoutPage = (CheckoutRoute as unknown as { options: { component: React.ComponentType } })
  .options.component;

const INTERNAL_ID = "ord_internal_recheck_ui";
const GATEWAY_ID = "order_rzp_recheck_ui";

const totals = (grandTotal: number) => ({
  success: true as const,
  data: {
    subtotal: grandTotal,
    taxes: 0,
    packingFee: 0,
    deliveryFee: 0,
    promoDiscount: 0,
    loyaltyDiscount: 0,
    grandTotal,
  },
});

const pendingDoc = () => ({
  success: true,
  data: {
    id: INTERNAL_ID,
    status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
    payment: { status: "pending" },
    reconciliation: null,
  },
});

const failedDoc = () => ({
  success: true,
  data: {
    id: INTERNAL_ID,
    status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
    payment: { status: "failed" },
    reconciliation: null,
  },
});

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  fixture.auth.uid = UID;
  fixture.auth.epoch = 0;
  fixture.handlers = null;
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
  fixture.cart.calculateTotals.mockResolvedValue(totals(500));
  fixture.cart.validateCart.mockResolvedValue({
    success: true,
    data: { valid: true, issues: [] },
  });
  fixture.createPaymentOrder.mockImplementation(async () => {
    usePaymentStore.getState().setInternalOrderId(INTERNAL_ID);
    usePaymentStore.getState().setGatewayOrderId(GATEWAY_ID);
    return {
      success: true,
      data: {
        orderId: GATEWAY_ID,
        razorpayOrderId: GATEWAY_ID,
        amount: 500,
        amountPaise: 50000,
        currency: "INR",
        receipt: "rcpt_recheck",
        keyId: "rzp_test_key",
      },
    };
  });
  fixture.initializeRazorpay.mockResolvedValue(undefined);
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
  fixture.finalizePaidOrder.mockResolvedValue({ success: true, data: { id: INTERNAL_ID } });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

async function mount() {
  await act(async () => root.render(<CheckoutPage />));
  await act(async () => {});
}

function payButton(): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll("button")).find(
    (b) =>
      !b.closest("[data-recovery-reason]") &&
      /pay|place order/i.test(b.textContent ?? "") &&
      !/check payment status/i.test(b.textContent ?? ""),
  );
  expect(button).toBeDefined();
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

describe("/checkout pre-modal SDK_LOAD_FAILED + server payment recheck", () => {
  it("SDK_LOAD_FAILED re-arms Pay with retryable honest copy and never writes reconciliation", async () => {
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
    expect(store.failure).toMatchObject({
      code: "SDK_LOAD_FAILED",
      retryable: true,
      message: "Checkout could not load — check your connection and tap Pay to try again.",
    });
    expect(store.reconciliationPending).toBe(false);
    expect(loadPaymentReconciliation(UID)).toBeNull();
    expect(fixture.recheckPaymentStatus).not.toHaveBeenCalled();
    expect(payButton().getAttribute("aria-disabled")).not.toBe("true");
  });

  it("SDK_LOAD_FAILED never clears an OLDER unresolved durable reconciliation record", async () => {
    fixture.openCheckout.mockImplementation(
      async (handlers: NonNullable<typeof fixture.handlers>) => {
        persistPaymentReconciliation(UID, {
          internalOrderId: "ord_older_session",
          gatewayOrderId: "order_older_gateway",
          reason: "PAYMENT_SYNC_PENDING",
          basketHash: "bh_older",
        });
        handlers.onFailure({ code: "SDK_LOAD_FAILED" });
      },
    );
    await mount();
    await act(async () => payButton().click());
    await flush();

    expect(loadPaymentReconciliation(UID)?.internalOrderId).toBe("ord_older_session");
    expect(usePaymentStore.getState().reconciliationPending).toBe(true);
    expect(payButton().getAttribute("aria-disabled")).toBe("true");
  });

  it("dismissal + server recheck 'uncaptured' unlocks Pay after fresh Firestore shows failed payment", async () => {
    fixture.getOrder.mockResolvedValueOnce(pendingDoc()).mockResolvedValueOnce(pendingDoc());
    fixture.getOrder.mockResolvedValue(failedDoc());
    // First read on dismissal stays pending; subsequent strict read after server
    // recheck returns the server-stamped failed payment.
    fixture.getOrder.mockReset();
    let reads = 0;
    fixture.getOrder.mockImplementation(async () => {
      reads += 1;
      return reads === 1 ? pendingDoc() : failedDoc();
    });
    fixture.recheckPaymentStatus.mockResolvedValue({
      success: true,
      data: { outcome: "uncaptured", orderId: INTERNAL_ID },
    });
    fixture.openCheckout.mockImplementation(
      async (handlers: NonNullable<typeof fixture.handlers>) => {
        handlers.onCancel();
      },
    );

    await mount();
    await act(async () => payButton().click());
    await flush();

    expect(fixture.recheckPaymentStatus).toHaveBeenCalledWith({ orderId: INTERNAL_ID });
    // Never passed the gateway order id.
    expect(fixture.recheckPaymentStatus).not.toHaveBeenCalledWith({ orderId: GATEWAY_ID });
    expect(reads).toBe(2);
    expect(loadPaymentReconciliation(UID)).toBeNull();
    expect(usePaymentStore.getState().reconciliationPending).toBe(false);
    expect(usePaymentStore.getState().status).toBe("failed");
    expect(usePaymentStore.getState().failure?.retryable).toBe(true);
    expect(payButton().getAttribute("aria-disabled")).not.toBe("true");
    expect(fixture.toast.info).toHaveBeenCalledWith("Payment not completed — you can try again.");
  });

  it("dismissal + server 'pending' keeps do-not-pay guard and manual Check button unlocks once proven", async () => {
    fixture.recheckPaymentStatus.mockResolvedValue({
      success: true,
      data: { outcome: "pending", orderId: INTERNAL_ID },
    });
    fixture.openCheckout.mockImplementation(
      async (handlers: NonNullable<typeof fixture.handlers>) => {
        handlers.onCancel();
      },
    );

    await mount();
    await act(async () => payButton().click());
    await flush();

    expect(loadPaymentReconciliation(UID)).not.toBeNull();
    expect(usePaymentStore.getState().reconciliationPending).toBe(true);
    expect(payButton().getAttribute("aria-disabled")).toBe("true");
    const action = checkStatusButton();
    expect(action).toBeDefined();
    expect(action!.disabled).toBe(false);

    fixture.recheckPaymentStatus.mockResolvedValue({
      success: true,
      data: { outcome: "uncaptured", orderId: INTERNAL_ID },
    });
    fixture.getOrder.mockResolvedValue(failedDoc());

    await act(async () => action!.click());
    await flush();

    expect(loadPaymentReconciliation(UID)).toBeNull();
    expect(usePaymentStore.getState().reconciliationPending).toBe(false);
    expect(payButton().getAttribute("aria-disabled")).not.toBe("true");
  });

  it("onBridgeStalled shows recovery panel + Check button and STILL verifies a late signed onSuccess", async () => {
    fixture.recheckPaymentStatus.mockResolvedValue({
      success: true,
      data: { outcome: "pending", orderId: INTERNAL_ID },
    });

    await mount();
    await act(async () => payButton().click());
    await flush();
    expect(fixture.handlers).not.toBeNull();

    // Modal is still open; bridge stalls.
    await act(async () => fixture.handlers!.onBridgeStalled!());
    await flush();

    expect(container.querySelector("[data-recovery-reason]")).not.toBeNull();
    expect(checkStatusButton()).toBeDefined();
    // Do-not-pay guard holds Pay shut while outcome is unproven.
    expect(usePaymentStore.getState().reconciliationPending).toBe(true);
    expect(payButton().getAttribute("aria-disabled")).toBe("true");
    expect(fixture.verifyPayment).not.toHaveBeenCalled();

    // Late genuine Razorpay handler arrives with a signature AFTER stall.
    fixture.verifyPayment.mockResolvedValue({
      success: true,
      data: { verified: true, confirmedOrderId: INTERNAL_ID, paymentId: "pay_late_signed" },
    });
    await act(async () => {
      await fixture.handlers!.onSuccess({
        orderId: GATEWAY_ID,
        paymentId: "pay_late_signed",
        signature: "sig_late_valid_checkout",
        method: "online",
      });
    });
    await flush();

    expect(fixture.verifyPayment).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentId: "pay_late_signed",
        signature: "sig_late_valid_checkout",
      }),
    );
    expect(fixture.finalizePaidOrder).toHaveBeenCalledTimes(1);
    expect(usePaymentStore.getState().reconciliationPending).toBe(false);
  });

  it("OS tab kill (burg.rzp.openModal) promotes reconciliation and verifies server before unlocking Retry", async () => {
    sessionStorage.setItem(
      "burg.rzp.openModal",
      JSON.stringify({
        gatewayOrderId: GATEWAY_ID,
        at: Date.now() - 2_000,
        internalOrderId: INTERNAL_ID,
        uid: UID,
      }),
    );
    fixture.getOrder.mockResolvedValue(pendingDoc());
    fixture.recheckPaymentStatus.mockResolvedValue({
      success: true,
      data: { outcome: "pending", orderId: INTERNAL_ID },
    });

    await mount();
    await flush();

    expect(sessionStorage.getItem("burg.rzp.openModal")).toBeNull();
    expect(fixture.recheckPaymentStatus).toHaveBeenCalledWith({ orderId: INTERNAL_ID });
    expect(usePaymentStore.getState().reconciliationPending).toBe(true);
    expect(payButton().getAttribute("aria-disabled")).toBe("true");

    // Once server confirms non-capture, manual Check unlocks Retry cleanly.
    fixture.recheckPaymentStatus.mockResolvedValue({
      success: true,
      data: { outcome: "uncaptured", orderId: INTERNAL_ID },
    });
    fixture.getOrder.mockResolvedValue(failedDoc());

    const checkBtn = checkStatusButton();
    expect(checkBtn).toBeDefined();
    await act(async () => checkBtn!.click());
    await flush();

    expect(loadPaymentReconciliation(UID)).toBeNull();
    expect(usePaymentStore.getState().reconciliationPending).toBe(false);
    expect(payButton().getAttribute("aria-disabled")).not.toBe("true");
  });

  it("ignores another user's burg.rzp.openModal breadcrumb", async () => {
    sessionStorage.setItem(
      "burg.rzp.openModal",
      JSON.stringify({
        gatewayOrderId: GATEWAY_ID,
        at: Date.now() - 2_000,
        internalOrderId: INTERNAL_ID,
        uid: "someone_else_uid",
      }),
    );

    await mount();
    await flush();

    expect(usePaymentStore.getState().reconciliationPending).toBe(false);
    expect(fixture.recheckPaymentStatus).not.toHaveBeenCalled();
    expect(sessionStorage.getItem("burg.rzp.openModal")).not.toBeNull();
  });

  it("consumes UPI/mobile Razorpay redirect params on /checkout, verifies, finalizes & navigates", async () => {
    window.history.replaceState(
      null,
      "",
      `/checkout?razorpay_payment_id=pay_upi_redirect&razorpay_order_id=${GATEWAY_ID}&razorpay_signature=sig_upi_redirect`,
    );
    fixture.verifyPayment.mockResolvedValue({
      success: true,
      data: { verified: true, confirmedOrderId: INTERNAL_ID, paymentId: "pay_upi_redirect" },
    });

    await mount();
    await flush();

    expect(window.location.search).toBe("");
    expect(fixture.verifyPayment).toHaveBeenCalledWith(
      expect.objectContaining({
        orderId: GATEWAY_ID,
        paymentId: "pay_upi_redirect",
        signature: "sig_upi_redirect",
      }),
    );
    expect(fixture.finalizePaidOrder).toHaveBeenCalledWith(
      expect.objectContaining({ transactionId: "pay_upi_redirect" }),
    );
    expect(fixture.navigate).toHaveBeenCalledWith(
      expect.objectContaining({ to: "/orders/$orderId/track", replace: true }),
    );
  });
});
