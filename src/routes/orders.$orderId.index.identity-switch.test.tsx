/** @vitest-environment jsdom */
/**
 * Account switch while the order-details page stays mounted.
 *
 * The page seeded its local order from the persisted orders cache, kept that
 * cache on `ok(null)` and keyed its load effect on orderId only, so an
 * in-place switch on a shared device kept showing the previous account's
 * order (items, totals, delivery address/contact) and tracking timeline.
 *
 * Mounts the REAL route with the REAL orders store; only the repository,
 * auth store, shell and reorder hook are faked. The auth store is a real
 * zustand store so the switch re-renders subscribers.
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Order } from "@/features/orders";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({
  orderId: "order-shared",
  getOrder: vi.fn(),
  getTracking: vi.fn(),
  buildShareMessage: vi.fn(),
  buildTrackUrl: vi.fn(() => "/track"),
  cancelOrder: vi.fn(),
  navigate: vi.fn(),
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

// Test-only: importing the checkout barrel reaches QuickAuthSheet -> the
// loyalty store -> "@/core/config/firebase". Keep the graph inert; nothing
// here asserts on Firebase.
vi.mock("@/core/config/firebase", () => ({
  app: {},
  auth: {},
  db: {},
  isFirebaseConfigured: true,
  firestoreSettings: { ignoreUndefinedProperties: true },
  FirebaseConfigMissingKeysError: class extends Error {},
  initAppCheck: async () => {},
  getAppCheckToken: async () => null,
}));

vi.mock("@tanstack/react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-router")>();
  return {
    ...actual,
    useNavigate: () => fixture.navigate,
    Link: ({ to, children, ...rest }: any) => (
      <a href={String(to)} {...rest}>
        {children}
      </a>
    ),
    createFileRoute: (path: string) => (opts: any) => ({
      ...opts,
      options: opts,
      useParams: () => ({ orderId: fixture.orderId }),
      useSearch: () => ({}),
      useNavigate: () => fixture.navigate,
      _$path: path,
    }),
  };
});

vi.mock("@/features/auth/components/ProtectedRoute", () => ({
  ProtectedRoute: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock("@/shared/layouts/AppShell", () => ({
  AppShell: ({ title, children }: { title?: string; children: React.ReactNode }) => (
    <main>
      {title ? <h1>{title}</h1> : null}
      {children}
    </main>
  ),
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

vi.mock("@/features/orders/repositories/OrderRepository", () => ({
  orderRepository: {
    getOrder: fixture.getOrder,
    getTracking: fixture.getTracking,
    buildShareMessage: fixture.buildShareMessage,
    buildTrackUrl: fixture.buildTrackUrl,
    cancelOrder: fixture.cancelOrder,
    getOrderForReceipt: vi.fn(async () => null),
  },
}));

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

import { orderRepository } from "@/features/orders/repositories/OrderRepository";
import { useAuthStore } from "@/features/auth/state/authStore";
import { useOrdersStore } from "@/features/orders/state/ordersStore";
import { Route } from "./orders.$orderId.index";

const OrderDetailsPage = (Route as unknown as { options: { component: React.ComponentType } })
  .options.component;

const currentUid = () => useAuthStore.getState().user?.id ?? null;

const orderA = (): Order =>
  ({
    id: fixture.orderId,
    shortCode: "BG-AAAAAA",
    status: { code: "OUT_FOR_DELIVERY", label: "On the way", kind: "in_progress", terminal: false },
    fulfillment: "delivery",
    store: { id: "store-a", name: "A Outlet", address: "A Store Street", phone: "+919000000001" },
    address: {
      label: "A Home",
      line1: "12 A Lane",
      line2: "Near A Park",
      city: "Surat",
      state: "Gujarat",
      pincode: "395001",
      contactName: "Alice A",
      contactPhone: "+919000000001",
    },
    items: [
      {
        id: "p1",
        lineId: "a-line",
        name: "Smashed A Burger",
        quantity: 2,
        unitPrice: 55,
        customizations: [],
      },
    ],
    totals: { subtotal: 110, taxes: 1, deliveryFee: 0, grandTotal: 111 },
    payment: { method: "online", label: "Paid Online", status: "paid" },
    deliveryPartner: { name: "Courier A", phone: "+919111111111" },
    placedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
  }) as unknown as Order;

const trackingA = () => ({
  orderId: fixture.orderId,
  status: { code: "OUT_FOR_DELIVERY", label: "On the way", kind: "in_progress", terminal: false },
  steps: [
    { code: "PLACED", title: "A timeline placed", state: "completed" },
    { code: "OUT_FOR_DELIVERY", title: "A timeline transit", state: "current" },
  ],
  etaMinutes: 12,
  refreshedAt: new Date().toISOString(),
});

const A_MARKERS = [
  "BG-AAAAAA",
  "A Outlet",
  "12 A Lane",
  "Alice A",
  "+919000000001",
  "Smashed A Burger",
  "₹111.00",
  "A timeline transit",
] as const;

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
  await act(async () => root.render(<OrderDetailsPage />));
  await flush();
}

const text = () => container.textContent ?? "";

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  useOrdersStore.setState({ byId: {}, ids: [], activeOrderId: null });
  useAuthStore.setState({
    status: "authenticated",
    accessToken: "fixture",
    user: { id: "uid-A", phone: "+910000000001" },
  });
  // The repository answers for whoever is signed in at call time; account B
  // cannot see A's order or its timeline.
  fixture.getOrder.mockImplementation(async () =>
    currentUid() === "uid-A" ? { success: true, data: orderA() } : { success: true, data: null },
  );
  fixture.getTracking.mockImplementation(async () =>
    currentUid() === "uid-A" ? { success: true, data: trackingA() } : { success: true, data: null },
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

describe("order details across an in-place account switch", () => {
  it("drops the previous account's order, address, contact and timeline on a uid change", async () => {
    // The shared device still holds A's cached order when B signs in.
    useOrdersStore.setState({
      byId: { [fixture.orderId]: orderA() },
      ids: [fixture.orderId],
      activeOrderId: null,
    });

    await mount();

    // Warm-up control: A's data really renders before the switch.
    for (const marker of A_MARKERS) expect(text()).toContain(marker);

    await act(async () => {
      useAuthStore.setState({ user: { id: "uid-B", phone: "+910000000002" } });
    });
    await flush();

    for (const marker of A_MARKERS) expect(text()).not.toContain(marker);
    expect(text()).not.toContain("Near A Park");
    expect(text()).not.toContain("Gujarat");
    expect(text()).toContain("Order not found");
  });

  it("keeps the same user's order and timeline across a token/phone refresh", async () => {
    useOrdersStore.setState({
      byId: { [fixture.orderId]: orderA() },
      ids: [fixture.orderId],
      activeOrderId: null,
    });

    await mount();
    for (const marker of A_MARKERS) expect(text()).toContain(marker);

    // Same uid, refreshed profile fields: this is NOT an identity change.
    await act(async () => {
      useAuthStore.setState({
        accessToken: "refreshed",
        user: { id: "uid-A", phone: "+910000000099" },
      });
    });
    await flush();

    for (const marker of A_MARKERS) expect(text()).toContain(marker);
    expect(fixture.getOrder).toHaveBeenCalledTimes(1);
    expect(fixture.getTracking).toHaveBeenCalledTimes(1);
  });

  it("keeps the cached order on ok(null) for the same identity", async () => {
    useOrdersStore.setState({
      byId: { [fixture.orderId]: orderA() },
      ids: [fixture.orderId],
      activeOrderId: null,
    });
    // A miss for the account that owns the cache must not wipe the page.
    fixture.getOrder.mockResolvedValue({ success: true, data: null });

    await mount();

    expect(text()).toContain("BG-AAAAAA");
    expect(text()).not.toContain("Order not found");
  });
});
