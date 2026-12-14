/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * The confirmation screen is a receipt for ONE customer's order: it seeds from
 * the persisted orders cache, listens on orders/{orderId}, can cancel the
 * order and can write the WhatsApp consent flag. After a session ends, a shared
 * device must not render the previous customer's receipt nor keep doing any of
 * that. This mounts the REAL route component with the REAL ProtectedRoute and
 * only the auth store / data layer stubbed.
 */
const fixture = vi.hoisted(() => {
  const orderId = "ord_guard_1";
  return {
    orderId,
    order: {
      id: orderId,
      shortCode: "SUR-GUARD-7",
      whatsappOptIn: false,
      fulfillment: "delivery" as const,
      estimatedAt: null,
      status: "preparing",
      petpoojaStatus: null,
      store: { name: "Vesu Outlet", address: "1 Main Road, Vesu" },
      payment: { label: "UPI", status: "paid" },
      items: [{ lineId: "l1", name: "Guard Burger", quantity: 1, unitPrice: 199 }],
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
    },
    auth: {
      isBootstrapped: true,
      status: "guest" as string,
      user: null as { id: string; phone: string; name?: string } | null,
      logout: vi.fn(async () => {}),
    },
    navigate: vi.fn(),
    getOrder: vi.fn(),
    doc: vi.fn(() => ({ path: `orders/${orderId}` })),
    onSnapshot: vi.fn(() => vi.fn()),
  };
});

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: (path: string) => (opts: Record<string, unknown>) => ({
    ...opts,
    options: opts,
    _$path: path,
    useParams: () => ({ orderId: fixture.orderId }),
  }),
  useNavigate: () => fixture.navigate,
  useRouterState: ({ select }: { select: (state: unknown) => unknown }) =>
    select({
      location: {
        href: `/order-confirmation/${fixture.orderId}`,
        pathname: `/order-confirmation/${fixture.orderId}`,
      },
    }),
  Link: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
}));

// The REAL guard is under test here, so authStore is the only auth piece
// stubbed: it answers the guard's selectors from a mutable state object.
vi.mock("@/features/auth/state/authStore", () => ({
  useAuthStore: Object.assign(
    (select: (state: typeof fixture.auth) => unknown) => select(fixture.auth),
    { getState: () => fixture.auth },
  ),
}));

vi.mock("@/shared/layouts/AppShell", () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => <main>{children}</main>,
}));
vi.mock("@/shared/components/feedback/AppToaster", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
vi.mock("@/shared/hooks/useHydrated", () => ({ useHydrated: () => true }));
vi.mock("@/core/services/haptics", () => ({
  HapticService: {
    notification: vi.fn(async () => {}),
    selection: vi.fn(),
    impact: vi.fn(async () => {}),
  },
}));
// Non-null db + spyable onSnapshot: if the page's subscription effect runs,
// the test can see it. A null db would make the assertion pass vacuously.
vi.mock("@/core/config/firebase", () => ({ db: {} }));
vi.mock("firebase/firestore", () => ({
  doc: fixture.doc,
  onSnapshot: fixture.onSnapshot,
}));
vi.mock("@/features/orders", () => ({
  orderRepository: {
    getOrder: fixture.getOrder,
    setWhatsappOptIn: vi.fn(async () => ({ success: true })),
    cancelOrder: vi.fn(async () => ({ success: false })),
    buildShareMessage: vi.fn(async () => ({ success: false })),
    buildTrackUrl: vi.fn(() => ""),
  },
  useOrdersStore: (selector: (state: unknown) => unknown) =>
    selector({ byId: { [fixture.orderId]: fixture.order } }),
  selectOrderById: (id: string) => (state: { byId: Record<string, unknown> }) =>
    state.byId[id] ?? null,
  orderPaymentState: () => "paid",
  CancelOrderDialog: () => null,
  OrderStatusBadge: () => null,
  OrderPriceSummary: () => null,
  OrderSuccessCelebration: () => null,
  EstimatedDeliveryCountdown: () => null,
}));
vi.mock("@/features/checkout", () => ({ ReviewItemsList: () => null }));
vi.mock("@/features/notifications/components/PushOptInCard", () => ({
  PushOptInCard: () => null,
}));
vi.mock("@/features/notifications/pushPrompt", () => ({
  readPushPromptDecision: () => "dismissed",
  shouldOfferPushPrompt: () => false,
}));
vi.mock("@/shared/platform/pushNotifications", () => ({
  getPushStatusSnapshot: () => ({ permission: "granted", enabled: true }),
  requestPushPermissionsWithListeners: vi.fn(async () => {}),
}));
vi.mock("@/shared/platform/platform", () => ({ getPlatform: () => "web" }));

import { Route as ConfirmationRoute } from "./order-confirmation.$orderId";

const OrderConfirmationPage = (
  ConfirmationRoute as unknown as { options: { component: React.ComponentType } }
).options.component;

let container: HTMLDivElement;
let root: Root;

async function mount() {
  await act(async () => root.render(<OrderConfirmationPage />));
  await act(async () => {});
}

beforeEach(() => {
  vi.clearAllMocks();
  fixture.auth.isBootstrapped = true;
  fixture.auth.status = "guest";
  fixture.auth.user = null;
  fixture.getOrder.mockResolvedValue({ success: true, data: fixture.order });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe("order-confirmation auth guard", () => {
  it.each(["guest", "session_expired"])(
    "does not render the cached receipt or open the orders snapshot when the session is %s",
    async (status) => {
      fixture.auth.status = status;
      fixture.auth.user = null;

      await mount();

      // Nothing from the persisted orders seed may reach the screen.
      expect(container.textContent).not.toContain("SUR-GUARD-7");
      expect(container.textContent).not.toContain("Vesu Outlet");
      expect(container.textContent).not.toContain("Track your order");
      // Neither the read nor the realtime listener may start.
      expect(fixture.getOrder).not.toHaveBeenCalled();
      expect(fixture.doc).not.toHaveBeenCalled();
      expect(fixture.onSnapshot).not.toHaveBeenCalled();
      // The guard sends the visitor to login instead of showing the receipt.
      expect(fixture.navigate).toHaveBeenCalledWith(
        expect.objectContaining({ to: "/auth/login" }),
      );
    },
  );

  it("keeps the confirmation readable and subscribes for the signed-in owner", async () => {
    fixture.auth.status = "authenticated";
    fixture.auth.user = { id: "cust_owner", phone: "+919800000001" };

    await mount();

    // The legitimate just-paid flow still renders the receipt...
    expect(container.textContent).toContain("SUR-GUARD-7");
    expect(container.textContent).toContain("Vesu Outlet");
    expect(container.textContent).toContain("Track your order");
    // ...reads the owner's order and opens exactly one live listener.
    expect(fixture.getOrder).toHaveBeenCalledWith(fixture.orderId);
    expect(fixture.doc).toHaveBeenCalledWith({}, "orders", fixture.orderId);
    expect(fixture.onSnapshot).toHaveBeenCalledTimes(1);
    // An authenticated owner is never redirected to login.
    expect(fixture.navigate).not.toHaveBeenCalledWith(
      expect.objectContaining({ to: "/auth/login" }),
    );
  });
});
