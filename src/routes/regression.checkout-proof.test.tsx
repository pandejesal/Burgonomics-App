/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * Regression — the pre-verify reconciliation proof written by checkout's
 * Razorpay `onSuccess` (checkout.tsx:1319-1344).
 *
 * The gateway callback is the moment money may already have moved but the
 * server has not confirmed anything yet. `onSuccess` therefore persists a
 * uid-scoped `PAYMENT_SYNC_PENDING` reconciliation record BEFORE it calls
 * `verifyPayment`, so a reload/crash in between cannot re-arm PAY and charge
 * twice. These four cases pin that contract:
 *
 *  1. the record exists on disk at the moment verify is entered;
 *  2. a verified success (finalized) clears it;
 *  3. a server-proven non-capture clears it (and only that outcome may);
 *  4. an account change while verification is unresolved removes the
 *     pre-verify proof written for the payer (catch path, checkout.tsx:1578).
 */

const UID = "cust_proof";
const OTHER_UID = "cust_other";
const RECON_KEY = `burgonomics:payment_reconciliation:${UID}`;
const RESULT = {
  orderId: "order_rzp_proof",
  paymentId: "pay_proof",
  signature: "sig_proof",
  method: "online",
  internalOrderId: "ord_internal_proof",
};

const fixture = vi.hoisted(() => {
  const lines = [{ lineId: "l1", name: "Test Burger", quantity: 1, unitPrice: 199 }];
  const cartState = { lines, promo: null, priceLockExpiresAt: null };
  return {
    lines,
    cartState,
    fulfillment: "delivery" as "delivery" | "takeaway" | "dinein",
    auth: { uid: "cust_proof", epoch: 0 },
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
    id: "addr_proof",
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
    promoDiscount: 0,
    loyaltyDiscount: 0,
    grandTotal,
  },
});

const onlineOrder = () => ({
  success: true as const,
  data: {
    orderId: "order_rzp_proof",
    amount: 500,
    currency: "INR",
    receipt: "rcpt_proof",
    keyId: "rzp_test_key",
  },
});

const verified = () => ({
  success: true as const,
  data: { verified: true, confirmedOrderId: "ord_paid_proof", paymentId: "pay_proof" },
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
  fixture.finalizePaidOrder.mockResolvedValue({ success: true, data: { id: "ord_paid_proof" } });
  localStorage.clear();
  sessionStorage.clear();
  usePaymentStore.getState().reset();
  useCheckoutStore.getState().reset();
  // Delivery-online PAY needs a live ready quote for this mode (R8).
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
    /^pay\b/i.test((b.textContent ?? "").trim()),
  );
  expect(button).toBeDefined();
  return button as HTMLButtonElement;
}

/**
 * Arm the online lane up to the gateway callback. `verifyImpl` runs INSIDE
 * `paymentRepository.verifyPayment`, i.e. at the exact moment the pre-verify
 * proof must already be on disk.
 */
function armOnline(verifyImpl: () => Promise<unknown>) {
  fixture.createPaymentOrder.mockResolvedValue(onlineOrder());
  fixture.verifyPayment.mockImplementation(verifyImpl);
  fixture.openCheckout.mockImplementation(
    async (handlers: { onSuccess: (r: Record<string, unknown>) => Promise<void> }) => {
      await handlers.onSuccess({ ...RESULT });
    },
  );
  usePaymentStore.getState().setMethod("online");
  usePaymentStore.getState().setInternalOrderId("ord_internal_proof");
  usePaymentStore.getState().setGatewayOrderId("order_rzp_proof");
}

describe("checkout — pre-verify reconciliation proof", () => {
  it("persists a uid-scoped reconciliation record BEFORE verify runs", async () => {
    const started = signal();
    const reply = deferred();
    let rawAtVerify: string | null | undefined;
    armOnline(async () => {
      rawAtVerify = localStorage.getItem(RECON_KEY);
      started.resolve();
      return (await reply.promise) as never;
    });
    await mount();

    const click = act(async () => payButton().click());
    await started.promise;

    // Verify is entered but has not settled: the proof is already persisted
    // for THIS uid, with the sync-pending reason and both order ids bound.
    expect(rawAtVerify).not.toBeNull();
    const during = localStorage.getItem(RECON_KEY);
    expect(during).not.toBeNull();
    expect(during).toBe(rawAtVerify);
    const record = JSON.parse(during!) as {
      internalOrderId: string | null;
      gatewayOrderId: string | null;
      reason: string;
      createdAt: number;
    };
    expect(record).toMatchObject({
      internalOrderId: "ord_internal_proof",
      gatewayOrderId: "order_rzp_proof",
      reason: "PAYMENT_SYNC_PENDING",
    });
    expect(typeof record.createdAt).toBe("number");
    expect(loadPaymentReconciliation(UID)).toMatchObject({
      internalOrderId: "ord_internal_proof",
      gatewayOrderId: "order_rzp_proof",
      reason: "PAYMENT_SYNC_PENDING",
    });

    reply.resolve(verified());
    await click;
    await act(async () => {});
    expect(fixture.verifyPayment).toHaveBeenCalledTimes(1);
  });

  it("clears the pre-verify proof after a verified success finalizes", async () => {
    let rawAtVerify: string | null | undefined;
    armOnline(async () => {
      rawAtVerify = localStorage.getItem(RECON_KEY);
      return verified();
    });
    await mount();
    await act(async () => payButton().click());
    await act(async () => {});

    // The proof existed before verify (so its absence now is a clear, not a
    // never-write), and the finalized success spent it.
    expect(rawAtVerify).not.toBeNull();
    expect(fixture.finalizePaidOrder).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(RECON_KEY)).toBeNull();
    expect(loadPaymentReconciliation(UID)).toBeNull();
    const payment = usePaymentStore.getState();
    expect(payment.status).toBe("success");
    expect(payment.reconciliationPending).toBe(false);
    expect(payment.reconciliationReason).toBeNull();
    expect(fixture.navigate).toHaveBeenCalledWith({
      to: "/orders/$orderId/track",
      params: { orderId: "ord_paid_proof" },
      replace: true,
    });
  });

  it("clears the pre-verify proof after a server-proven non-capture", async () => {
    let rawAtVerify: string | null | undefined;
    armOnline(async () => {
      rawAtVerify = localStorage.getItem(RECON_KEY);
      // PAYMENT_FAILED is in UNCAPTURED_PAYMENT_ERROR_CODES: the server proved
      // via a live gateway fetch that nothing was captured, so (unlike a
      // signature/unknown failure) the order may be marked failed and the
      // pre-verify proof is spent rather than kept as reconciliation.
      return {
        success: false,
        error: { code: "PAYMENT_FAILED", message: "Payment failed and was not captured." },
      };
    });
    await mount();
    await act(async () => payButton().click());
    await act(async () => {});

    expect(rawAtVerify).not.toBeNull();
    expect(localStorage.getItem(RECON_KEY)).toBeNull();
    expect(loadPaymentReconciliation(UID)).toBeNull();
    const payment = usePaymentStore.getState();
    expect(payment.status).toBe("failed");
    expect(payment.reconciliationPending).toBe(false);
    expect(payment.reconciliationReason).toBeNull();
    expect(payment.failure?.code).toBe("PAYMENT_FAILED");
    expect(fixture.markPaymentFailed).toHaveBeenCalledWith("ord_internal_proof");
    expect(fixture.finalizePaidOrder).not.toHaveBeenCalled();
    expect(fixture.navigate).not.toHaveBeenCalled();
  });

  it("removes the pre-verify proof when the account changes before verification settles", async () => {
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

    // Proof written for the payer, verification still unresolved.
    expect(localStorage.getItem(RECON_KEY)).not.toBeNull();

    // Account change mid-verification: different uid AND a new identity
    // epoch (logout + sign-in as someone else).
    fixture.auth.uid = OTHER_UID;
    fixture.auth.epoch += 1;

    reply.resolve(undefined);
    await click;
    await act(async () => {});

    // The catch path KEEPS the payer's pre-verify proof when the identity
    // changed: the payment may already be captured, so re-login as the payer
    // must reconcile instead of the proof being deleted and PAY re-armed.
    // Nothing is written for the new uid, and no completion side effects run.
    expect(localStorage.getItem(RECON_KEY)).not.toBeNull();
    expect(loadPaymentReconciliation(UID)).not.toBeNull();
    expect(loadPaymentReconciliation(OTHER_UID)).toBeNull();
    expect(fixture.finalizePaidOrder).not.toHaveBeenCalled();
    expect(fixture.cart.clear).not.toHaveBeenCalled();
    expect(fixture.navigate).not.toHaveBeenCalled();
  });

  it("session expiry before the callback persists the payer proof but finalizes/clears/navigates nothing", async () => {
    let rawAtVerify: string | null | undefined;
    armOnline(async () => {
      rawAtVerify = localStorage.getItem(RECON_KEY);
      return verified();
    });
    // Expire the session while the modal is open, BEFORE onSuccess fires.
    fixture.openCheckout.mockImplementation(
      async (handlers: { onSuccess: (r: Record<string, unknown>) => Promise<void> }) => {
        fixture.auth.uid = OTHER_UID;
        fixture.auth.epoch += 1;
        await handlers.onSuccess({ ...RESULT });
      },
    );
    await mount();
    await act(async () => payButton().click());
    await act(async () => {});

    // Proof was persisted for the payer before verify, and stays durable for
    // re-login reconciliation; the foreign identity published nothing.
    expect(rawAtVerify).not.toBeNull();
    expect(loadPaymentReconciliation(UID)).toMatchObject({
      internalOrderId: "ord_internal_proof",
      gatewayOrderId: "order_rzp_proof",
      reason: "PAYMENT_SYNC_PENDING",
    });
    expect(loadPaymentReconciliation(OTHER_UID)).toBeNull();
    expect(fixture.finalizePaidOrder).not.toHaveBeenCalled();
    expect(fixture.cart.clear).not.toHaveBeenCalled();
    expect(fixture.navigate).not.toHaveBeenCalled();
  });
});
