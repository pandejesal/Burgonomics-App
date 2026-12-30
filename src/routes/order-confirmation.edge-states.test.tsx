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
    fulfillment: "delivery" as string,
    estimatedAt: null,
    status: "preparing" as unknown,
    petpoojaStatus: null,
    store: { name: "Vesu Outlet", address: "1 Main Road, Vesu" },
    payment: { label: "UPI", status: "paid" },
    items: [{ lineId: "l1", name: "Burger", quantity: 1, unitPrice: 199 }],
    totals: {
      subtotal: 199,
      taxes: 10,
      packingFee: 10,
      deliveryFee: 0,
      promoDiscount: 0,
      loyaltyDiscount: 0,
      grandTotal: 219,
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
    ...opts,
    options: opts,
    _$path: path,
    useParams: () => ({ orderId: fixture.order.id }),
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
  HapticService: {
    notification: vi.fn(async () => {}),
    selection: vi.fn(),
    impact: vi.fn(async () => {}),
  },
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
    open ? (
      <button type="button" onClick={onConfirm}>
        Confirm cancellation
      </button>
    ) : null,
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
  fixture.order.status = "preparing";
  fixture.order.fulfillment = "delivery";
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

  it("keeps the WhatsApp switch off and never toasts success when the server returns success:false", async () => {
    fixture.setWhatsappOptIn.mockResolvedValue({
      success: false,
      error: { code: "WRITE_FAILED", message: "We couldn't save your WhatsApp preference." },
    });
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

  it("renders a completion summary — not the placed celebration — when a delivered order is reopened", async () => {
    fixture.order.status = {
      code: "DELIVERED",
      label: "Delivered",
      kind: "completed",
      terminal: true,
    };
    await mount();
    const text = container.textContent ?? "";
    // The reopened receipt is read-only: no "being prepared" claim, no
    // WhatsApp/tracking CTA that belongs to a live order.
    expect(text).toMatch(/is complete/i);
    expect(text).toMatch(/read-only receipt/i);
    expect(text).not.toMatch(/being prepared/i);
    expect(text).not.toMatch(/Track your order/i);
    expect(text).not.toMatch(/Send updates via WhatsApp/i);
    // It offers the real navigation paths instead.
    expect(text).toMatch(/View order details/i);
    expect(text).toMatch(/View all orders/i);
  });

  it("renders a completion summary for a picked-up takeaway order", async () => {
    fixture.order.status = {
      code: "PICKED_UP",
      label: "Picked up",
      kind: "completed",
      terminal: true,
    };
    fixture.order.fulfillment = "takeaway";
    await mount();
    const text = container.textContent ?? "";
    expect(text).toMatch(/Picked up/i);
    expect(text).not.toMatch(/being prepared/i);
    expect(text).not.toMatch(/Counter pickup token/i);
  });

  // W18-R1-F03: READY_TO_SERVE is in_progress / non-terminal in the catalog
  // (the dine-in recipe still expects COMPLETED), so it must keep the live
  // receipt instead of a read-only "is complete" summary.
  it.each([
    ["flat string", "READY_TO_SERVE"],
    [
      "object meta",
      { code: "READY_TO_SERVE", label: "Ready to serve", kind: "in_progress", terminal: false },
    ],
  ])("keeps the live receipt for a %s READY_TO_SERVE order", async (_shape, status) => {
    fixture.order.status = status;
    fixture.order.fulfillment = "dinein";
    await mount();
    const text = container.textContent ?? "";
    expect(text).toMatch(/Track your order/i);
    expect(text).not.toMatch(/is complete/i);
    expect(text).not.toMatch(/read-only receipt/i);
  });

  it("keeps the completion summary for a flat-string COMPLETED order", async () => {
    fixture.order.status = "COMPLETED";
    await mount();
    const text = container.textContent ?? "";
    expect(text).toMatch(/is complete/i);
    expect(text).not.toMatch(/Track your order/i);
  });

  it.each([
    ["flat string", "REFUNDED"],
    ["object meta", { code: "REFUNDED", label: "Refunded", kind: "cancelled", terminal: true }],
  ])(
    "routes a %s REFUNDED order to the cancelled receipt, never the celebration (W17-R1-F05)",
    async (_shape, status) => {
      fixture.order.status = status;
      // A refunded order reads "paid" from the payment truth; the status is
      // what must decide that there is nothing left to celebrate.
      fixture.paymentState = "paid";
      await mount();
      const text = container.textContent ?? "";
      expect(text).toMatch(/Order cancelled/i);
      expect(text).toMatch(/will not be prepared/i);
      expect(text).not.toMatch(/Track your order/i);
      expect(text).not.toMatch(/Send updates via WhatsApp/i);
    },
  );
});
