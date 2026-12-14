/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => {
  const order = {
    id: "ord_edge",
    shortCode: "SUR-EDGE-1",
    whatsappOptIn: false,
    fulfillment: "delivery" as const,
    estimatedAt: null,
    status: "preparing",
    petpoojaStatus: null,
    store: { name: "Vesu Outlet", address: "1 Main Road, Vesu" },
    payment: { label: "UPI", status: "paid" },
    items: [{ lineId: "l1", name: "Burger", quantity: 1, unitPrice: 199 }],
    totals: {
      subtotal: 199, taxes: 10, packingFee: 10, deliveryFee: 0,
      promoDiscount: 0, loyaltyDiscount: 0, grandTotal: 219,
    },
    promo: null,
    tableNumber: "",
  };
  return {
    order,
    orders: [order] as unknown[],
    paymentState: "paid" as string,
    getOrder: vi.fn(),
    setWhatsappOptIn: vi.fn(),
    cancelOrder: vi.fn(),
    toastError: vi.fn(),
    toastSuccess: vi.fn(),
    navigate: vi.fn(async () => {}),
  };
});

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: (path: string) => (opts: Record<string, unknown>) => ({
    ...opts, options: opts, _$path: path, useParams: () => ({ orderId: fixture.order.id }),
  }),
  useNavigate: () => fixture.navigate,
  Link: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
}));
vi.mock("@/shared/layouts/AppShell", () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => <main>{children}</main>,
}));
// This suite exercises the receipt edge states; the auth gate itself is
// covered by order-confirmation.auth-guard.test.tsx.
vi.mock("@/features/auth/components/ProtectedRoute", () => ({
  ProtectedRoute: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock("@/shared/components/feedback/AppToaster", () => ({
  toast: { success: fixture.toastSuccess, error: fixture.toastError, info: vi.fn() },
}));
vi.mock("@/shared/hooks/useHydrated", () => ({ useHydrated: () => true }));
vi.mock("@/core/services/haptics", () => ({
  HapticService: { notification: vi.fn(async () => {}), selection: vi.fn(), impact: vi.fn(async () => {}) },
}));
vi.mock("@/core/config/firebase", () => ({ db: null }));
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
vi.mock("@/features/orders", () => ({
  orderRepository: {
    getOrder: fixture.getOrder,
    setWhatsappOptIn: fixture.setWhatsappOptIn,
    cancelOrder: fixture.cancelOrder,
    buildShareMessage: vi.fn(async () => ({ success: false })),
    buildTrackUrl: vi.fn(() => ""),
  },
  useOrdersStore: (selector: (s: { orders: unknown[] }) => unknown) =>
    selector({ orders: fixture.orders }),
  selectOrderById: (id: string) => (state: { orders: Array<{ id: string }> }) =>
    state.orders.find((o) => o.id === id) ?? null,
  orderPaymentState: () => fixture.paymentState,
  CancelOrderDialog: ({ open, onConfirm }: { open: boolean; onConfirm: () => void }) =>
    open ? <button type="button" onClick={onConfirm}>Confirm cancellation</button> : null,
  OrderStatusBadge: () => null,
  OrderPriceSummary: () => null,
  OrderSuccessCelebration: () => null,
  EstimatedDeliveryCountdown: () => null,
}));
vi.mock("@/features/checkout", () => ({ ReviewItemsList: () => null }));
vi.mock("@/features/auth/state/authStore", () => ({
  useAuthStore: Object.assign((s: (v: { user: null }) => unknown) => s({ user: null }), {
    getState: () => ({ user: null }),
  }),
}));

import { Route as ConfirmationRoute } from "./order-confirmation.$orderId";

const OrderConfirmationPage = (
  ConfirmationRoute as unknown as { options: { component: React.ComponentType } }
).options.component;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  fixture.orders = [fixture.order];
  fixture.paymentState = "paid";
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

function buttonByText(text: string): HTMLButtonElement {
  const btn = [...container.querySelectorAll("button")].find((b) =>
    b.textContent?.trim().startsWith(text),
  );
  expect(btn, `button "${text}"`).toBeTruthy();
  return btn as HTMLButtonElement;
}

describe("order-confirmation edge states", () => {
  it("announces loading via a status region while the order loads", async () => {
    fixture.orders = [];
    fixture.getOrder.mockReturnValue(new Promise(() => {}));
    await mount();
    const status = container.querySelector('[role="status"]');
    expect(status).toBeTruthy();
    expect(status?.getAttribute("aria-busy")).toBe("true");
    expect(container.textContent).toMatch(/loading your order/i);
  });

  it("re-enables the WhatsApp switch and reports the error when the save throws", async () => {
    fixture.setWhatsappOptIn.mockRejectedValue(new Error("network down"));
    await mount();
    const toggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Send updates via WhatsApp"]',
    );
    expect(toggle).toBeTruthy();
    await act(async () => toggle?.click());
    await act(async () => {});
    expect(toggle?.disabled).toBe(false);
    expect(toggle?.getAttribute("aria-checked")).toBe("false");
    expect(fixture.toastError).toHaveBeenCalled();
    expect(fixture.toastSuccess).not.toHaveBeenCalled();
  });

  it("re-enables Cancel order and reports the error when cancellation throws", async () => {
    fixture.paymentState = "unpaid";
    fixture.cancelOrder.mockRejectedValue(new Error("network down"));
    await mount();
    await act(async () => buttonByText("Cancel order").click());
    await act(async () => buttonByText("Confirm cancellation").click());
    await act(async () => {});
    const cancel = buttonByText("Cancel order");
    expect(cancel.disabled).toBe(false);
    expect(cancel.textContent).not.toMatch(/cancelling/i);
    expect(fixture.toastError).toHaveBeenCalled();
  });
});
