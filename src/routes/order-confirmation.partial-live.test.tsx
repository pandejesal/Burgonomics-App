/** @vitest-environment jsdom */
/**
 * W16-R1 F02/F05: a legacy/partial order document and the live snapshot merge.
 *
 * F02: the confirmation route dereferenced `order.items`, `order.payment`,
 * `order.totals` and `order.shortCode` unconditionally, so a legacy doc missing
 * any of them landed in the error boundary. This mounts the route with the REAL
 * ReviewItemsList / OrderPriceSummary / OrderStatusBadge / countdown and only
 * the order repository faked.
 *
 * F05: the live listener merged statuses with a raw object spread. A flat
 * string status (legacy shape) exploded into character-index keys and lost the
 * update. Both sides are now resolved through the status catalog first.
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({
  order: {} as Record<string, any>,
  getOrder: vi.fn(),
  setWhatsappOptIn: vi.fn(),
  cancelOrder: vi.fn(),
  // The route imports orderPaymentState from the orders barrel; tests that
  // exercise the real unpaid/paid branch install the real implementation.
  orderPaymentState: null as null | ((order: any, now?: number) => string),
  listener: null as null | ((snap: { exists: () => boolean; data: () => unknown }) => void),
  listenerError: null as null | ((err: Error) => void),
  unsubscribe: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: (path: string) => (opts: Record<string, unknown>) => ({
    ...opts,
    options: opts,
    _$path: path,
    useParams: () => ({ orderId: fixture.order.id ?? "ord_partial" }),
  }),
  useNavigate: () => vi.fn(),
  Link: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
}));
vi.mock("@/shared/layouts/AppShell", () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => <main>{children}</main>,
}));
vi.mock("@/features/auth/components/ProtectedRoute", () => ({
  ProtectedRoute: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock("@/shared/components/feedback/AppToaster", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
vi.mock("@/shared/hooks/useHydrated", () => ({ useHydrated: () => true }));
vi.mock("@/core/services/haptics", () => ({
  HapticService: { notification: vi.fn(), selection: vi.fn(), impact: vi.fn(async () => {}) },
}));
vi.mock("@/core/config/firebase", () => ({ db: { kind: "db" } }));
vi.mock("firebase/firestore", () => ({
  doc: (_db: unknown, path: string, id: string) => ({ path, id }),
  onSnapshot: (
    _ref: unknown,
    next: (snap: { exists: () => boolean; data: () => unknown }) => void,
    onError?: (err: Error) => void,
  ) => {
    fixture.listener = next;
    fixture.listenerError = onError ?? null;
    return fixture.unsubscribe;
  },
}));
vi.mock("@/features/notifications/components/PushOptInCard", () => ({ PushOptInCard: () => null }));
vi.mock("@/features/notifications/pushPrompt", () => ({
  readPushPromptDecision: () => null,
  shouldOfferPushPrompt: () => false,
}));
vi.mock("@/shared/platform/pushNotifications", () => ({
  getPushStatusSnapshot: () => ({ permission: "default", enabled: false }),
  requestPushPermissionsWithListeners: vi.fn(async () => {}),
}));
vi.mock("@/shared/platform/platform", () => ({
  getPlatform: () => "web",
  isIOS: () => false,
}));
vi.mock("@/features/auth/state/authStore", () => {
  const authState = { user: { id: "cust_w16" } };
  return {
    useAuthStore: Object.assign((select: (s: typeof authState) => unknown) => select(authState), {
      getState: () => authState,
      subscribe: () => () => {},
    }),
  };
});

// Only the non-visual order plumbing is faked. OrderPriceSummary,
// OrderStatusBadge, EstimatedDeliveryCountdown and the checkout
// ReviewItemsList are the REAL modules under test.
vi.mock("@/features/orders", async () => {
  const { OrderPriceSummary } = await import("@/features/orders/components/OrderPriceSummary");
  const { OrderStatusBadge } = await import("@/features/orders/components/OrderStatusBadge");
  const { EstimatedDeliveryCountdown } =
    await import("@/features/orders/components/EstimatedDeliveryCountdown");
  return {
    orderRepository: {
      getOrder: fixture.getOrder,
      setWhatsappOptIn: fixture.setWhatsappOptIn,
      cancelOrder: fixture.cancelOrder,
      buildShareMessage: vi.fn(async () => ({ success: false })),
      buildTrackUrl: vi.fn(() => ""),
    },
    useOrdersStore: (selector: (s: { byId: Record<string, unknown> }) => unknown) =>
      selector({ byId: {} }),
    selectOrderById: (id: string) => (state: { byId: Record<string, unknown> }) =>
      state.byId[id] ?? null,
    orderPaymentState: (order: unknown, now?: number) =>
      fixture.orderPaymentState ? fixture.orderPaymentState(order, now) : "paid",
    CancelOrderDialog: ({ open, onConfirm }: { open: boolean; onConfirm: () => void }) =>
      open ? (
        <button type="button" onClick={onConfirm}>
          Confirm cancellation
        </button>
      ) : null,
    OrderStatusBadge,
    OrderPriceSummary,
    OrderSuccessCelebration: () => null,
    EstimatedDeliveryCountdown,
  };
});

import { Route as ConfirmationRoute } from "./order-confirmation.$orderId";
import { orderPaymentState as realOrderPaymentState } from "@/features/orders/utils/paymentState";

const OrderConfirmationPage = (
  ConfirmationRoute as unknown as { options: { component: React.ComponentType } }
).options.component;

function baseOrder(overrides: Record<string, unknown> = {}): Record<string, any> {
  return {
    id: "ord_w16_live",
    shortCode: "BG-W16",
    whatsappOptIn: false,
    fulfillment: "delivery",
    estimatedAt: null,
    status: "PREPARING",
    petpoojaStatus: null,
    store: { name: "Vesu Outlet", address: "1 Main Road, Vesu" },
    payment: { method: "online", label: "UPI", status: "paid" },
    items: [],
    totals: {
      subtotal: 199,
      taxes: 10,
      packingFee: 10,
      deliveryFee: 0,
      promoDiscount: 0,
      grandTotal: 219,
    },
    promo: null,
    tableNumber: "",
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  fixture.listener = null;
  fixture.orderPaymentState = null;
  fixture.order = baseOrder();
  fixture.getOrder.mockResolvedValue({ success: true, data: fixture.order });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

async function mount() {
  await act(async () => root.render(<OrderConfirmationPage />));
  await act(async () => {});
}

async function emitLive(data: Record<string, unknown>) {
  expect(fixture.listener, "live listener registered").toBeTruthy();
  await act(async () => {
    fixture.listener?.({ exists: () => true, data: () => data });
  });
}

describe("F02: partial/legacy order document renders", () => {
  it("renders a missing items/payment/totals/shortCode order instead of crashing", async () => {
    fixture.order = {
      id: "ord_partial",
      fulfillment: "delivery",
      store: { name: "Vesu Outlet", address: "1 Main Road, Vesu" },
      placedAt: new Date().toISOString(),
      status: { code: "PREPARING", label: "Preparing", kind: "in_progress", terminal: false },
    };
    fixture.getOrder.mockResolvedValue({ success: true, data: fixture.order });
    await mount();

    const text = container.textContent ?? "";
    // Real ReviewItemsList over the derived empty array.
    expect(container.querySelector('ul[aria-label="Order items"]')).not.toBeNull();
    expect(text).toContain("(0 Items)");
    // Default payment block, not `undefined · undefined`. The line is derived
    // from the payment state now (W18-R1-F01): no payment information at all
    // reads as the honest awaiting copy, never a claimed status.
    expect(text).toContain("Payment · Awaiting Payment");
    // No totals object: the summary is withheld with honest copy.
    expect(text).toContain("isn't available for this order");
    // shortCode derived from the id (last 6, upper-cased).
    expect(text).toContain("ARTIAL");
    expect(text).not.toContain("undefined");
  });
});

describe("F01 (W18-R1): payment line follows the server's paid truth", () => {
  it("renders Paid when the nested payment.status disagrees with a top-level paid marker", async () => {
    fixture.order = baseOrder({
      payment: { method: "online", label: "UPI", status: "pending" },
      paymentStatus: "completed",
    });
    fixture.getOrder.mockResolvedValue({ success: true, data: fixture.order });
    await mount();

    const text = container.textContent ?? "";
    expect(text).toContain("UPI · Paid");
    expect(text).not.toContain("Awaiting Payment");
  });

  it("keeps the cash tender labels unchanged", async () => {
    fixture.order = baseOrder({
      payment: { method: "cod", label: "Cash", status: "CASH_PENDING" },
    });
    fixture.getOrder.mockResolvedValue({ success: true, data: fixture.order });
    await mount();
    expect(container.textContent).toContain("Cash · Cash on Delivery (Pending)");
  });
});

describe("F05: live snapshot status merge", () => {
  it("merges two flat-string statuses instead of exploding them into characters", async () => {
    await mount();
    await emitLive({ status: "OUT_FOR_DELIVERY" });

    const text = container.textContent ?? "";
    expect(text).toContain("Out for delivery");
    expect(text).not.toContain("Preparing your order");
    // A character-index spread would leave the honest unknown label.
    expect(text).not.toContain("Update in progress");
  });

  it("keeps the catalog kind for a code-only live object", async () => {
    fixture.order = baseOrder({ status: { code: "PREPARING" } });
    fixture.getOrder.mockResolvedValue({ success: true, data: fixture.order });
    await mount();
    await emitLive({ status: { code: "REFUNDED" } });

    // resolveOrderStatus maps REFUNDED to kind "cancelled" (terminal); a raw
    // code-only merge lost that and kept rendering the live receipt.
    expect(container.textContent).toContain("Order cancelled");
  });

  it("keeps the catalog label/terminal for a code-only live object", async () => {
    fixture.order = baseOrder({
      status: { code: "PREPARING", label: "Grilling", kind: "in_progress", terminal: false },
    });
    fixture.getOrder.mockResolvedValue({ success: true, data: fixture.order });
    await mount();
    await emitLive({ status: { code: "DELIVERED" } });

    const text = container.textContent ?? "";
    // The completion summary reads the merged meta's label: catalog
    // "Delivered", not the stale cached "Grilling".
    expect(text).toContain("Delivered");
    expect(text).not.toContain("Grilling");
  });
});

describe("F01 (W19-R1): the live snapshot keeps the server's paid truth", () => {
  async function mountUnpaidLive() {
    // The real helper drives the unpaid branch; the receipt's payment line
    // already reads the same real module.
    fixture.orderPaymentState = realOrderPaymentState;
    fixture.order = baseOrder({
      payment: { method: "online", label: "UPI", status: "pending" },
    });
    fixture.getOrder.mockResolvedValue({ success: true, data: fixture.order });
    await mount();
    expect(container.textContent).toContain("Payment not completed");
    expect(container.textContent).toContain("Complete payment");
  }

  it.each([
    ["top-level paymentStatus", { paymentStatus: "captured" }],
    ["dotted payment.status only", { "payment.status": "paid" }],
    ["top-level captured amount only", { capturedAmountPaise: 21900 }],
  ])("leaves the unpaid branch when the live doc writes %s", async (_label, paidTruth) => {
    await mountUnpaidLive();
    await emitLive(paidTruth);

    const text = container.textContent ?? "";
    expect(text).not.toContain("Payment not completed");
    expect(text).not.toContain("Complete payment");
    expect(text).toContain("UPI · Paid");
  });

  it("keeps the existing nested payment.status merge", async () => {
    await mountUnpaidLive();
    await emitLive({ payment: { status: "paid" } });

    const text = container.textContent ?? "";
    expect(text).not.toContain("Payment not completed");
    expect(text).toContain("UPI · Paid");
  });
});

describe("W20-R1 F01: zero-payable unpaid order", () => {
  it("hides the dead-end pay CTA but keeps cancel", async () => {
    // Fully discounted order: the gateway refuses amount <= 0, so the pay CTA
    // would only end in INVALID_AMOUNT + markPaymentFailed.
    fixture.orderPaymentState = realOrderPaymentState;
    fixture.order = baseOrder({
      payment: { method: "online", label: "Free order", status: "pending" },
      totals: { subtotal: 150, taxes: 0, deliveryFee: 0, grandTotal: 0 },
    });
    fixture.getOrder.mockResolvedValue({ success: true, data: fixture.order });
    await mount();

    const text = container.textContent ?? "";
    expect(text).toContain("No payment due");
    expect(text).not.toContain("Complete payment");
    // The cancel path is still offered.
    expect(text).toContain("Cancel order");
  });

  it("never reads a negative total as zero-payable", async () => {
    // Unusable totals are not proven zero: the zero-due copy would claim
    // nothing is owed for an order that cannot be settled.
    fixture.orderPaymentState = realOrderPaymentState;
    fixture.order = baseOrder({
      payment: { method: "online", label: "UPI", status: "pending" },
      totals: { subtotal: 150, taxes: 0, deliveryFee: 0, grandTotal: -50 },
    });
    fixture.getOrder.mockResolvedValue({ success: true, data: fixture.order });
    await mount();

    const text = container.textContent ?? "";
    expect(text).not.toContain("No payment due");
    expect(text).toContain("Payment not completed");
  });

  it("shows a live-sync paused notice when the order listener errors", async () => {
    fixture.orderPaymentState = realOrderPaymentState;
    fixture.order = baseOrder({
      payment: { method: "online", label: "UPI", status: "paid" },
    });
    fixture.getOrder.mockResolvedValue({ success: true, data: fixture.order });
    await mount();
    expect(container.querySelector('[data-testid="confirmation-live-sync-notice"]')).toBeNull();

    await act(async () => {
      fixture.listenerError?.(new Error("permission-denied"));
    });
    const notice = container.querySelector('[data-testid="confirmation-live-sync-notice"]');
    expect(notice).not.toBeNull();
    expect(notice!.textContent).toContain("Live updates paused");
  });
});
