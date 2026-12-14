/** @vitest-environment jsdom */
/**
 * Account switch while the order-confirmation receipt stays mounted.
 *
 * The receipt seeded its local order from the persisted orders cache, kept it
 * on `ok(null)` and keyed its subscription effect on orderId only, so an
 * in-place switch on a shared device kept rendering the previous account's
 * receipt (order number, outlet, items, totals) and WhatsApp consent.
 *
 * Mounts the REAL route with a real subscribing auth store; the data layer
 * and unrelated leaves are faked.
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({
  orderId: "order-shared",
  cachedOrder: null as Record<string, unknown> | null,
  getOrder: vi.fn(),
  setWhatsappOptIn: vi.fn(),
  cancelOrder: vi.fn(),
  navigate: vi.fn(async () => {}),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: (path: string) => (opts: Record<string, unknown>) => ({
    ...opts,
    options: opts,
    _$path: path,
    useParams: () => ({ orderId: fixture.orderId }),
  }),
  useNavigate: () => fixture.navigate,
  Link: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
}));

vi.mock("@/shared/layouts/AppShell", () => ({
  AppShell: ({ title, children }: { title?: string; children: React.ReactNode }) => (
    <main>
      {title ? <h1>{title}</h1> : null}
      {children}
    </main>
  ),
}));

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

// No Firestore listener in this harness; the repository path is what matters.
vi.mock("@/core/config/firebase", () => ({ db: null }));

vi.mock("@/features/notifications/components/PushOptInCard", () => ({
  PushOptInCard: () => null,
}));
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

// A real subscribing auth store: the account switch must be a real store
// change, not a static shim that never re-renders the page.
vi.mock("@/features/auth/state/authStore", async () => {
  const { create } = await import("zustand");
  const useAuthStore = create<{
    status: string;
    accessToken: string | null;
    user: { id: string; phone: string } | null;
  }>(() => ({ status: "authenticated", accessToken: "fixture", user: null }));
  return {
    useAuthStore,
    selectIsAuthenticated: (s: {
      status: string;
      accessToken: string | null;
      user: { id?: string; phone?: string } | null;
    }) => s.status === "authenticated" && !!s.accessToken && !!s.user?.id && !!s.user?.phone,
  };
});

vi.mock("@/features/orders", () => ({
  orderRepository: {
    getOrder: fixture.getOrder,
    setWhatsappOptIn: fixture.setWhatsappOptIn,
    cancelOrder: fixture.cancelOrder,
    buildShareMessage: vi.fn(async () => ({ success: false })),
    buildTrackUrl: vi.fn(() => ""),
  },
  useOrdersStore: (selector: (s: { byId: Record<string, unknown> }) => unknown) =>
    selector(
      fixture.cachedOrder ? { byId: { [fixture.orderId]: fixture.cachedOrder } } : { byId: {} },
    ),
  selectOrderById: (id: string) => (state: { byId: Record<string, unknown> }) =>
    state.byId[id] ?? null,
  orderPaymentState: () => "paid",
  CancelOrderDialog: () => null,
  OrderStatusBadge: () => null,
  OrderPriceSummary: ({ totals }: { totals?: { grandTotal?: number } }) => (
    <div data-testid="price-summary">{totals?.grandTotal ?? ""}</div>
  ),
  OrderSuccessCelebration: () => null,
  EstimatedDeliveryCountdown: () => null,
}));

vi.mock("@/features/checkout", () => ({
  ReviewItemsList: ({ lines }: { lines: Array<{ name?: string }> }) => (
    <ul>
      {lines.map((line, index) => (
        <li key={index}>{line.name}</li>
      ))}
    </ul>
  ),
}));

import { Route as ConfirmationRoute } from "./order-confirmation.$orderId";
import { useAuthStore } from "@/features/auth/state/authStore";

const OrderConfirmationPage = (
  ConfirmationRoute as unknown as { options: { component: React.ComponentType } }
).options.component;

const currentUid = () => useAuthStore.getState().user?.id ?? null;

const orderA = () => ({
  id: fixture.orderId,
  shortCode: "BG-AAAAAA",
  whatsappOptIn: true,
  fulfillment: "delivery",
  estimatedAt: null,
  status: { code: "OUT_FOR_DELIVERY", label: "On the way", kind: "in_progress", terminal: false },
  petpoojaStatus: null,
  store: { name: "A Outlet", address: "1 A Road" },
  payment: { label: "UPI", status: "paid" },
  items: [{ lineId: "a-line", name: "A Burger", quantity: 1, unitPrice: 111 }],
  totals: {
    subtotal: 111,
    taxes: 0,
    packingFee: 0,
    deliveryFee: 0,
    promoDiscount: 0,
    grandTotal: 111,
  },
  promo: null,
  tableNumber: "",
});

const A_MARKERS = ["BG-AAAAAA", "A Outlet", "1 A Road", "A Burger"] as const;

let container: HTMLDivElement;
let root: Root;

async function flush() {
  for (let tick = 0; tick < 4; tick += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function mount() {
  await act(async () => root.render(<OrderConfirmationPage />));
  await flush();
}

const text = () => container.textContent ?? "";

beforeEach(() => {
  vi.clearAllMocks();
  fixture.cachedOrder = orderA();
  useAuthStore.setState({
    status: "authenticated",
    accessToken: "fixture",
    user: { id: "uid-A", phone: "+910000000001" },
  });
  // The repository answers for whoever is signed in at call time; account B
  // cannot see A's order.
  fixture.getOrder.mockImplementation(async () =>
    currentUid() === "uid-A" ? { success: true, data: orderA() } : { success: true, data: null },
  );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document.body.innerHTML = "";
});

describe("order confirmation across an in-place account switch", () => {
  it("drops the previous account's receipt on a uid change", async () => {
    await mount();
    for (const marker of A_MARKERS) expect(text()).toContain(marker);

    await act(async () => {
      useAuthStore.setState({ user: { id: "uid-B", phone: "+910000000002" } });
    });
    await flush();

    for (const marker of A_MARKERS) expect(text()).not.toContain(marker);
    expect(text()).toContain("Order Not Found");
  });

  it("keeps the same user's receipt across a token/phone refresh", async () => {
    await mount();
    for (const marker of A_MARKERS) expect(text()).toContain(marker);

    await act(async () => {
      useAuthStore.setState({
        accessToken: "refreshed",
        user: { id: "uid-A", phone: "+910000000099" },
      });
    });
    await flush();

    for (const marker of A_MARKERS) expect(text()).toContain(marker);
    expect(fixture.getOrder).toHaveBeenCalledTimes(1);
  });
});
