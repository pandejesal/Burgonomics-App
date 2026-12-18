/** @vitest-environment jsdom */
/**
 * W14-R1-F01: a legacy/malformed order document can carry no `status`.
 *
 * The confirmation route handed the raw `order.status` to
 * EstimatedDeliveryCountdown and OrderStatusBadge, both of which dereference
 * it, so such a doc landed in the error boundary. The route now normalizes the
 * status first; this mounts it with the REAL badge/countdown to prove it.
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => {
  const order = {
    id: "ord_no_status",
    shortCode: "BG-NOSTATUS",
    whatsappOptIn: false,
    fulfillment: "delivery" as string,
    estimatedAt: null,
    // The finding: a legacy doc with no status at all.
    status: undefined as unknown,
    petpoojaStatus: null,
    store: { name: "Vesu Outlet", address: "1 Main Road, Vesu" },
    payment: { label: "UPI", status: "paid" },
    items: [],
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
    getOrder: vi.fn(),
    setWhatsappOptIn: vi.fn(),
    cancelOrder: vi.fn(),
    navigate: vi.fn(async () => {}),
    toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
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
// The auth gate itself is covered by order-confirmation.auth-guard.test.tsx.
vi.mock("@/features/auth/components/ProtectedRoute", () => ({
  ProtectedRoute: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock("@/shared/components/feedback/AppToaster", () => ({
  toast: fixture.toast,
}));
vi.mock("@/shared/hooks/useHydrated", () => ({ useHydrated: () => true }));
vi.mock("@/core/services/haptics", () => ({
  HapticService: { notification: vi.fn(), selection: vi.fn(), impact: vi.fn(async () => {}) },
}));
vi.mock("@/core/config/firebase", () => ({
  app: {},
  auth: {},
  db: null,
  isFirebaseConfigured: true,
  firestoreSettings: { ignoreUndefinedProperties: true },
  FirebaseConfigMissingKeysError: class extends Error {},
  initAppCheck: async () => {},
  getAppCheckToken: async () => null,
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
vi.mock("@/features/checkout", () => ({ ReviewItemsList: () => null }));
vi.mock("@/features/auth/state/authStore", () => {
  const authState = { user: { id: "cust_no_status", name: "Test Customer" } };
  return {
    useAuthStore: Object.assign((select: (s: typeof authState) => unknown) => select(authState), {
      getState: () => authState,
      subscribe: () => () => {},
    }),
  };
});
vi.mock("@/features/orders/repositories/OrderRepository", () => ({
  orderRepository: {
    getOrder: fixture.getOrder,
    setWhatsappOptIn: fixture.setWhatsappOptIn,
    cancelOrder: fixture.cancelOrder,
    buildShareMessage: vi.fn(async () => ({ success: false })),
    buildTrackUrl: vi.fn(() => ""),
  },
}));
// Celebration runs canvas confetti + motion; irrelevant to the status contract.
vi.mock("@/features/orders/components/OrderSuccessCelebration", () => ({
  OrderSuccessCelebration: () => null,
}));

import { Route as ConfirmationRoute } from "./order-confirmation.$orderId";

const OrderConfirmationPage = (
  ConfirmationRoute as unknown as { options: { component: React.ComponentType } }
).options.component;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  fixture.order.status = undefined;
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
  // A throw during render rejects this act() (React 19 reports it as an
  // uncaught error), so reaching the assertions below proves the page did not
  // land in the error boundary.
  await act(async () => root.render(<OrderConfirmationPage />));
  await act(async () => {});
}

describe("order-confirmation with a status-less legacy order (W14-R1-F01)", () => {
  it("renders the confirmation page without crashing the badge or countdown", async () => {
    await mount();
    const text = container.textContent ?? "";
    expect(text).toContain("BG-NOSTATUS");
    // Both components received a normalized meta: the badge shows honest
    // unknown copy and the countdown renders without a terminal deref crash.
    expect(text).toContain("Update in progress");
    expect(text).toContain("Estimate unavailable");
    expect(text).not.toContain("undefined");
  });
});
