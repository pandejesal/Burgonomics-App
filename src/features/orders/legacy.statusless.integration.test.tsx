/**
 * W15-R1-F01: a status-less legacy order through the REAL read/store path.
 *
 * Only the Firestore and HTTP boundaries are fakes: `OrderRepository`,
 * `ordersService`, the persisted orders store and the track / order-details /
 * confirmation route components are the real implementations. The document
 * has no `status` at all and an old `placedAt`, so the DEV status ticker must
 * not fabricate kitchen progress either.
 *
 * @vitest-environment jsdom
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => {
  let seq = 0;
  const f: any = {
    orderId: "qa_statusless_order",
    uid: "qa_statusless_uid_0",
    currentUser: null as null | { uid: string; getIdToken: () => Promise<string> },
    docs: new Map<string, Record<string, any>>(),
    getDocs: vi.fn(),
    getDoc: vi.fn(),
    onSnapshot: vi.fn(() => () => {}),
    navigate: vi.fn(),
    nextUid: () => {
      seq += 1;
      f.uid = `qa_statusless_uid_${seq}`;
      f.currentUser = { uid: f.uid, getIdToken: async () => "test-id-token" };
      return f.uid;
    },
  };
  return f;
});

vi.mock("@/core/config/firebase", () => ({
  auth: {
    get currentUser() {
      return fixture.currentUser;
    },
    authStateReady: async () => {},
  },
  db: { kind: "fake-db" },
  getAppCheckToken: async () => "test-app-check-token",
}));

// The real auth store pulls in the profile/notification stores and has a
// circular import through the cart repository. Give the one address-store
// subscriber a real zustand store without evaluating that whole graph.
vi.mock("@/features/auth/state/authStore", async () => {
  const { create } = await import("zustand");
  const useAuthStore = create<any>((set) => ({
    status: "authenticated",
    user: { id: fixture.uid, phone: "9999999999", name: "Test Customer" },
    accessToken: "test-access-token",
    refreshToken: "test-refresh-token",
    challenge: null,
    isBootstrapped: true,
    error: null,
    bootstrap: async () => {},
    requestOtp: async () => ({ ok: true }),
    verifyOtp: async () => ({ ok: true }),
    resendOtp: async () => ({ ok: true }),
    changePhone: () => {},
    logout: async () => {},
    clearError: () => {},
    setUser: (user: unknown) => set({ user }),
  }));
  return {
    useAuthStore,
    selectIsAuthenticated: (s: { status?: string; user?: unknown }) =>
      s.status === "authenticated" && !!s.user,
    getFirebaseSessionUid: async () => fixture.uid,
  };
});

vi.mock("@/core/network/httpClient", () => ({
  httpClient: { post: vi.fn(), get: vi.fn() },
}));

vi.mock("firebase/firestore", () => ({
  collection: (_db: unknown, path: string) => ({ path, kind: "collection" }),
  doc: (_db: unknown, path: string, id: string) => ({ path: `${path}/${id}`, id }),
  query: (ref: unknown, ...constraints: unknown[]) => ({ ...(ref as object), constraints }),
  where: (field: string, op: string, value: unknown) => ({ field, op, value }),
  limit: (count: number) => ({ limit: count }),
  getDocs: (q: unknown) => fixture.getDocs(q),
  getDoc: (ref: unknown) => fixture.getDoc(ref),
  onSnapshot: (...args: unknown[]) => fixture.onSnapshot(...args),
}));

vi.mock("@/features/orders", async () => {
  const repository = await import("@/features/orders/repositories/OrderRepository");
  const store = await import("@/features/orders/state/ordersStore");
  const payment = await import("@/features/orders/utils/paymentState");
  const badge = await import("@/features/orders/components/OrderStatusBadge");
  const models = await import("@/features/orders/models");
  return {
    orderRepository: repository.orderRepository,
    useOrdersStore: store.useOrdersStore,
    selectOrderById: store.selectOrderById,
    orderPaymentState: payment.orderPaymentState,
    displayOrderStatus: payment.displayOrderStatus,
    orderPayableAmount: models.orderPayableAmount,
    OrderStatusBadge: badge.OrderStatusBadge,
    useOrderTracking: () => ({
      snapshot: null,
      status: "idle",
      error: null,
      refresh: async () => {},
    }),
    OrderPriceSummary: () => null,
    OrderSuccessCelebration: () => null,
    EstimatedDeliveryCountdown: () => null,
    CancelOrderDialog: () => null,
    OrderTimeline: () => null,
    FulfillmentPanel: () => null,
    InvoiceDownloadButton: () => null,
  };
});

vi.mock("@/features/orders/hooks/useReorderItems", () => ({
  useReorderItems: () => ({
    reorder: vi.fn(async () => ({ success: false, addedCount: 0, outOfStockItems: [] })),
    isReordering: false,
    outOfStockModal: { isOpen: false, unavailableItems: [] },
    confirmReorderRemaining: vi.fn(),
    dismissOutOfStockModal: vi.fn(),
    pendingConfirmation: null,
    confirmPendingReorder: vi.fn(),
    cancelPendingReorder: vi.fn(),
  }),
}));
vi.mock("@/features/orders/components/ReorderDialogs", () => ({ ReorderDialogs: () => null }));
vi.mock("@/features/payments/components/PaymentRecoveryPanel", () => ({
  PaymentRecoveryPanel: () => null,
}));
vi.mock("@/features/orders/hooks/useStorePhone", () => ({ useStorePhone: () => undefined }));

vi.mock("@/features/tracking", () => ({
  DeliveryStepTracker: () => null,
  LiveOrderMap: () => null,
  RiderContactCard: () => null,
  usePorterLiveTracking: () => ({
    storeLocation: null,
    dropLocation: null,
    isTakeawayOrDineIn: true,
    paymentState: "cash",
    status: "idle",
  }),
}));
vi.mock("@/features/tracking/components/DeliveryCodeCard", () => ({
  DeliveryCodeCard: () => null,
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: Record<string, unknown>) => ({
    ...options,
    options,
    useParams: () => ({ orderId: fixture.orderId }),
    useSearch: () => ({}),
  }),
  useNavigate: () => fixture.navigate,
  Link: ({
    to,
    search,
    children,
    ...rest
  }: {
    to: string;
    search?: Record<string, string>;
    children?: React.ReactNode;
  }) => (
    <a href={search ? `${to}?${new URLSearchParams(search).toString()}` : String(to)} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock("@/shared/layouts/AppShell", () => ({
  AppShell: ({
    children,
    rightSlot,
  }: {
    children?: React.ReactNode;
    rightSlot?: React.ReactNode;
  }) => (
    <main>
      {rightSlot}
      {children}
    </main>
  ),
}));
vi.mock("@/shared/hooks/useHydrated", () => ({ useHydrated: () => true }));
vi.mock("@/features/auth/components/ProtectedRoute", () => ({
  ProtectedRoute: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/shared/components/feedback/AppToaster", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
vi.mock("@/core/services/haptics", () => ({
  HapticService: { impact: vi.fn(), selection: vi.fn(), notification: vi.fn() },
}));
vi.mock("@/features/checkout", () => ({ ReviewItemsList: () => null }));
vi.mock("@/features/notifications/components/PushOptInCard", () => ({ PushOptInCard: () => null }));
vi.mock("@/features/notifications/pushPrompt", () => ({
  readPushPromptDecision: () => "dismissed",
  shouldOfferPushPrompt: () => false,
}));
vi.mock("@/shared/platform/pushNotifications", () => ({
  getPushStatusSnapshot: () => ({ permission: "default" }),
  requestPushPermissionsWithListeners: vi.fn(),
}));
vi.mock("@/shared/platform/platform", () => ({
  getPlatform: () => "web",
  isNative: () => false,
  isIOS: () => false,
  isAndroid: () => false,
  isWeb: () => true,
}));

import { useOrdersStore } from "@/features/orders/state/ordersStore";
import { Route as TrackRoute } from "@/routes/orders.$orderId.track";
import { Route as DetailsRoute } from "@/routes/orders.$orderId.index";
import { Route as ConfirmationRoute } from "@/routes/order-confirmation.$orderId";

const TrackOrderPage = (TrackRoute as unknown as { options: { component: React.ComponentType } })
  .options.component;
const OrderDetailsPage = (
  DetailsRoute as unknown as { options: { component: React.ComponentType } }
).options.component;
const OrderConfirmationPage = (
  ConfirmationRoute as unknown as { options: { component: React.ComponentType } }
).options.component;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

async function mount(Page: React.ComponentType) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(<Page />));
  // Let the route's load effect (getTracking then getOrder) settle.
  for (let i = 0; i < 4; i += 1) await act(async () => {});
  return container;
}

async function unmount() {
  if (root) await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
}

beforeEach(() => {
  vi.clearAllMocks();
  fixture.nextUid();
  fixture.docs.clear();
  useOrdersStore.setState({ byId: {}, ids: [], activeOrderId: null } as never);
  window.localStorage.clear();

  // A legacy document: no status key at all, an old placedAt, and the
  // server-created cash fields the customer app must still render.
  fixture.docs.set(`orders/${fixture.orderId}`, {
    customerId: fixture.uid,
    userId: fixture.uid,
    branchId: "branch_a",
    orderId: fixture.orderId,
    shortCode: "BG-LEGACY",
    orderType: "takeaway",
    fulfillment: "takeaway",
    paymentMethod: "cod",
    paymentStatus: "pending",
    payment: { method: "cod", label: "Cash", status: "pending" },
    paymentChannel: "cash",
    cashDuePaise: 10900,
    store: {
      id: "s1",
      name: "Burgonomics CG Road",
      address: "CG Road",
      area: "Navrangpura",
      city: "Ahmedabad",
      phone: "9999999999",
    },
    items: [{ lineId: "l1", productId: "p1", name: "Hero Burger", unitPrice: 109, quantity: 1 }],
    totals: {
      subtotal: 109,
      taxes: 5.19,
      packingFee: 0,
      deliveryFee: 0,
      promoDiscount: 0,
      grandTotal: 109,
    },
    placedAt: new Date(Date.now() - 45_000).toISOString(),
  });

  fixture.getDocs.mockImplementation((q: any) => {
    const owner = (q.constraints ?? []).find((c: any) => c.field === "userId");
    const docs = [...fixture.docs.entries()]
      .filter(([, data]) => !owner || data[owner.field] === owner.value)
      .map(([path, data]) => ({ id: path.split("/").pop(), data: () => ({ ...data }) }));
    return {
      size: docs.length,
      empty: docs.length === 0,
      docs,
      forEach: (cb: (d: unknown) => void) => docs.forEach(cb),
    };
  });
  fixture.getDoc.mockImplementation((ref: any) => {
    const data = fixture.docs.get(ref.path);
    return {
      exists: () => data !== undefined,
      id: ref.id,
      data: () => (data ? { ...data } : undefined),
    };
  });
});

afterEach(async () => {
  await unmount();
});

describe("W15-R1-F01 — status-less legacy order through the real read/store path", () => {
  it("renders tracking without throwing and keeps the order readable", async () => {
    const track = await mount(TrackOrderPage);
    const text = track.textContent ?? "";
    expect(text).not.toContain("Order not found");
    expect(text).toContain("View Order Receipt");
    expect(text).not.toContain("undefined");
  });

  it("renders the order details page as Update in progress", async () => {
    const details = await mount(OrderDetailsPage);
    const text = details.textContent ?? "";
    expect(text).toContain("BG-LEGACY");
    expect(text).toContain("Update in progress");
    expect(text).not.toContain("undefined");
  });

  it("renders the confirmation page as Update in progress", async () => {
    const confirmation = await mount(OrderConfirmationPage);
    const text = confirmation.textContent ?? "";
    expect(text).toContain("BG-LEGACY");
    expect(text).toContain("Update in progress");
    expect(text).not.toContain("undefined");
  });
});
