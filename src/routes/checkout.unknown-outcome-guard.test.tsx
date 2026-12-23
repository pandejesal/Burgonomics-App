/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * Unknown-outcome guards on /checkout (P1 review):
 *
 *  1. Identity change during post-gateway verification threw: the catch must
 *     KEEP the uid-scoped pre-verify proof (money may already have moved), as
 *     payment.tsx does — deleting it re-arms PAY for a possibly captured
 *     payment. The record stays under the payer's uid, invisible to the new
 *     session, so re-login as the payer reconciles it.
 *  2. Gateway dismissal (`onCancel`) proves nothing about capture, so it must
 *     persist a durable uid-scoped do-not-pay record synchronously and block
 *     PAY — never release the guard with a "retry when ready" invite while
 *     capture is unproven.
 */

const UID = "cust_unknown";
const OTHER_UID = "cust_other_unknown";
const RECON_KEY = `burgonomics:payment_reconciliation:${UID}`;
const RESULT = {
  orderId: "order_rzp_unknown",
  paymentId: "pay_unknown",
  signature: "sig_unknown",
  method: "online",
  internalOrderId: "ord_internal_unknown",
};

const fixture = vi.hoisted(() => {
  const lines = [{ lineId: "l1", name: "Test Burger", quantity: 1, unitPrice: 199 }];
  const cartState = { lines, promo: null, priceLockExpiresAt: null };
  return {
    lines,
    cartState,
    fulfillment: "delivery" as "delivery" | "takeaway" | "dinein",
    auth: { uid: "cust_unknown", epoch: 0 },
    cart: {
      calculateTotals: vi.fn(),
      validateCart: vi.fn(),
      clear: vi.fn(async () => ({ success: true })),
    },
    createOrder: vi.fn(),
    finalizePaidOrder: vi.fn(),
    markPaymentFailed: vi.fn(async () => ({ success: true })),
    createPaymentOrder: vi.fn(),
    verifyPayment: vi.fn(),
    initializeRazorpay: vi.fn(async () => {}),
    openCheckout: vi.fn(),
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
    id: "addr_unknown",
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
    },
    razorpayAdapter: {
      initialize: fixture.initializeRazorpay,
      openCheckout: fixture.openCheckout,
    },
  };
});
vi.mock("@/features/payments/components/PaymentRecoveryPanel", () => ({
  PaymentRecoveryPanel: () => null,
}));
vi.mock("@/features/checkout/services/checkoutQuote", () => ({
  quoteCheckoutFees: vi.fn(async () => ({ status: "ready" })),
}));

import { useCheckoutStore } from "@/features/checkout";
import {
  computeBasketHash,
  loadPaymentReconciliation,
  usePaymentStore,
} from "@/features/payments/state/paymentStore";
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
    orderId: "order_rzp_unknown",
    amount: 500,
    currency: "INR",
    receipt: "rcpt_unknown",
    keyId: "rzp_test_key",
  },
});

const signal = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};

const deferred = () => {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>((r) => (resolve = r));
  return { promise, resolve };
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  fixture.auth.uid = UID;
  fixture.auth.epoch = 0;
  fixture.fulfillment = "delivery";
  fixture.cart.calculateTotals.mockReset();
  fixture.cart.validateCart.mockReset();
  fixture.createOrder.mockReset();
  fixture.finalizePaidOrder.mockReset();
  fixture.markPaymentFailed.mockReset().mockResolvedValue({ success: true });
  fixture.createPaymentOrder.mockReset();
  fixture.verifyPayment.mockReset();
  fixture.openCheckout.mockReset();
  fixture.initializeRazorpay.mockResolvedValue(undefined);
  fixture.cart.calculateTotals.mockResolvedValue(totals(500, 500));
  fixture.cart.validateCart.mockResolvedValue({ success: true, data: { valid: true, issues: [] } });
  fixture.finalizePaidOrder.mockResolvedValue({ success: true, data: { id: "ord_paid_unknown" } });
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
}

function payButton(): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll("button")).find((b) =>
    /pay|place order|choose fulfillment|under review/i.test(b.textContent ?? ""),
  );
  expect(button).toBeDefined();
  return button as HTMLButtonElement;
}

/** Arm the online lane up to the gateway callbacks. */
function armOnline(verifyImpl: () => Promise<unknown>) {
  // Like the real PaymentRepository.createPaymentOrder, binding the created
  // order's ids into the store (mount hydration clears any preset values).
  fixture.createPaymentOrder.mockImplementation(async () => {
    usePaymentStore.getState().setInternalOrderId("ord_internal_unknown");
    usePaymentStore.getState().setGatewayOrderId("order_rzp_unknown");
    return onlineOrder();
  });
  fixture.verifyPayment.mockImplementation(verifyImpl);
  fixture.openCheckout.mockImplementation(
    async (handlers: { onSuccess: (r: Record<string, unknown>) => Promise<void> }) => {
      await handlers.onSuccess({ ...RESULT });
    },
  );
  usePaymentStore.getState().setMethod("online");
  usePaymentStore.getState().setInternalOrderId("ord_internal_unknown");
  usePaymentStore.getState().setGatewayOrderId("order_rzp_unknown");
}

describe("checkout — unknown-outcome payment guards", () => {
  it("keeps the uid-scoped pre-verify proof when identity changes before verification settles", async () => {
    const started = signal();
    const reply = deferred();
    armOnline(async () => {
      started.resolve();
      await reply.promise;
      throw new Error("verification transport failed");
    });
    await mount();

    const click = act(async () => payButton().click());
    await started.promise;

    expect(localStorage.getItem(RECON_KEY)).not.toBeNull();

    fixture.auth.uid = OTHER_UID;
    fixture.auth.epoch += 1;

    reply.resolve(undefined);
    await click;
    await act(async () => {});

    // Money may have moved: the payer's durable proof survives the identity
    // change (scoped to the payer, invisible to the new session) so re-login
    // as the payer reconciles instead of re-arming PAY for a second charge.
    expect(localStorage.getItem(RECON_KEY)).not.toBeNull();
    expect(loadPaymentReconciliation(UID)).toMatchObject({
      internalOrderId: "ord_internal_unknown",
      gatewayOrderId: "order_rzp_unknown",
      reason: "PAYMENT_SYNC_PENDING",
    });
    expect(loadPaymentReconciliation(OTHER_UID)).toBeNull();
    // Nothing was published into the new session's state.
    expect(usePaymentStore.getState().reconciliationPending).toBe(false);
    expect(fixture.finalizePaidOrder).not.toHaveBeenCalled();
    expect(fixture.cart.clear).not.toHaveBeenCalled();
    expect(fixture.navigate).not.toHaveBeenCalled();
  });

  it("keeps the durable dismissal record for the submitting account after a cart edit", async () => {
    // A note/cart edit (or a session epoch change) invalidates the completion
    // scope while the gateway is open. The old gate skipped the record entirely
    // and re-armed PAY, so a possibly-captured payment left no trace.
    armOnline(async () => {
      throw new Error("verify must not run on the dismissal path");
    });
    let pendingCancel: (() => void) | null = null;
    let releaseOpen: (() => void) | null = null;
    fixture.openCheckout.mockImplementation(
      (handlers: { onCancel: () => void }) =>
        new Promise<void>((resolve) => {
          pendingCancel = handlers.onCancel;
          releaseOpen = resolve;
        }),
    );
    await mount();
    await act(async () => payButton().click());
    await act(async () => {});

    // The session advances (re-login / revocation) while the modal is open:
    // the submitted scope is now stale.
    await act(async () => {
      fixture.auth.epoch += 1;
    });
    await act(async () => pendingCancel?.());
    await act(async () => releaseOpen?.());
    await act(async () => {});

    const record = loadPaymentReconciliation(UID);
    expect(record).toMatchObject({
      internalOrderId: "ord_internal_unknown",
      gatewayOrderId: "order_rzp_unknown",
      reason: "PAYMENT_SYNC_PENDING",
      // The edited cart is not the charged basket, so no hash is bound.
      basketHash: null,
    });
    // Nothing is published into the now-different screen.
    expect(usePaymentStore.getState().reconciliationPending).toBe(false);
    expect(fixture.verifyPayment).not.toHaveBeenCalled();
  });

  it("persists a do-not-pay reconciliation record on gateway dismissal instead of inviting retry", async () => {
    armOnline(async () => {
      throw new Error("verify must not run on the dismissal path");
    });
    fixture.openCheckout.mockImplementation(async (handlers: { onCancel: () => void }) => {
      handlers.onCancel();
    });
    await mount();
    await act(async () => payButton().click());
    await act(async () => {});

    // Durable uid-scoped record for THIS basket, written synchronously on
    // dismissal: a reload / re-entry keeps blocking PAY for the same cart.
    expect(loadPaymentReconciliation(UID)).toMatchObject({
      internalOrderId: "ord_internal_unknown",
      gatewayOrderId: "order_rzp_unknown",
      reason: "PAYMENT_SYNC_PENDING",
      basketHash: computeBasketHash(fixture.cartState.lines, null),
    });
    expect(loadPaymentReconciliation(UID)?.finalizedOrderId ?? null).toBeNull();

    const store = usePaymentStore.getState();
    expect(store.reconciliationPending).toBe(true);
    expect(store.reconciliationReason).toBe("PAYMENT_SYNC_PENDING");
    expect(store.status).toBe("waiting");
    expect(store.failure?.retryable).toBe(false);
    expect(payButton().getAttribute("aria-disabled")).toBe("true");

    // No retry invitation while capture is unproven.
    const infoCopy = JSON.stringify(fixture.toast.info.mock.calls);
    expect(infoCopy).toMatch(/do not pay again/i);
    expect(infoCopy).not.toMatch(/retry when ready/i);

    expect(fixture.verifyPayment).not.toHaveBeenCalled();
    expect(fixture.finalizePaidOrder).not.toHaveBeenCalled();
    expect(fixture.navigate).not.toHaveBeenCalled();
  });
});
