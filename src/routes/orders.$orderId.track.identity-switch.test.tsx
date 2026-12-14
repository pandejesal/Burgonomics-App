/** @vitest-environment jsdom */
/**
 * Account switch while the tracking page stays mounted.
 *
 * The track page seeds its local order from the persisted orders cache, keeps
 * that cache on `ok(null)` and used to key its load effect / tracking
 * subscription on orderId only. On a shared device, signing in as another
 * account in place therefore kept painting the previous account's order
 * (number, address, rider contact, items, totals) and tracking snapshot.
 *
 * These mount the REAL route with the REAL orders store and the REAL tracking
 * hook; only the repositories, auth store, shell and tracking leaves are
 * faked. The auth store is a real zustand store so the switch actually
 * re-renders subscribers.
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Order, OrderTrackingSnapshot } from "@/features/orders/models";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({
  orderId: "order-shared",
  getOrder: vi.fn(),
  getTracking: vi.fn(),
  subscribeTracking: vi.fn(),
  cancelOrder: vi.fn(),
  navigate: vi.fn(),
  subscriptions: [] as Array<{
    listener: (snap: unknown) => void;
    stop: ReturnType<typeof vi.fn>;
    refresh: ReturnType<typeof vi.fn>;
  }>,
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

vi.mock("@tanstack/react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-router")>();
  return {
    ...actual,
    createFileRoute: () => (options: { component: React.ComponentType }) => ({
      options,
      useParams: () => ({ orderId: fixture.orderId }),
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
  };
});

vi.mock("@/shared/hooks/useHydrated", () => ({ useHydrated: () => true }));

vi.mock("@/shared/layouts/AppShell", () => ({
  AppShell: ({ title, children }: { title?: string; children?: React.ReactNode }) => (
    <main>
      {title ? <h1>{title}</h1> : null}
      {children}
    </main>
  ),
}));

vi.mock("@/features/auth/components/ProtectedRoute", () => ({
  ProtectedRoute: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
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
    subscribeTracking: fixture.subscribeTracking,
    buildTrackUrl: () => "/track",
  },
}));

vi.mock("@/features/orders/hooks/useStorePhone", () => ({
  useStorePhone: () => undefined,
}));

vi.mock("@/features/orders/services/ordersService", () => ({
  ordersService: { cancelOrder: fixture.cancelOrder },
}));

vi.mock("@/core/services/haptics", () => ({
  HapticService: { impact: vi.fn(), selection: vi.fn() },
}));

vi.mock("@/features/tracking/components/DeliveryCodeCard", () => ({
  DeliveryCodeCard: () => null,
}));

// Thin tracking leaves that echo exactly what the route hands them, so the
// assertions below see the page's own derivation (order + snapshot), not a
// component's internal copy.
vi.mock("@/features/tracking", () => ({
  DeliveryStepTracker: ({ tracking }: { tracking?: { stageName?: string } }) => (
    <div data-testid="stepper">{tracking?.stageName ?? ""}</div>
  ),
  LiveOrderMap: ({ customerAddressText }: { customerAddressText?: string }) => (
    <div data-testid="map-address">{customerAddressText ?? ""}</div>
  ),
  RiderContactCard: ({ tracking }: { tracking?: { riderName?: string; riderPhone?: string } }) => (
    <div data-testid="rider-contact">
      {tracking?.riderName ?? ""}|{tracking?.riderPhone ?? ""}
    </div>
  ),
  usePorterLiveTracking: (order: Order | null) => {
    const delivery = (order as { delivery?: { riderName?: string; riderPhone?: string } } | null)
      ?.delivery;
    return {
      stageName: order?.status?.label ?? "",
      riderName: delivery?.riderName ?? null,
      riderPhone: delivery?.riderPhone ?? null,
      storeLocation:
        order?.store && typeof order.store.lat === "number"
          ? { lat: order.store.lat, lng: order.store.lng as number }
          : null,
      dropLocation:
        order?.address && typeof order.address.lat === "number"
          ? { lat: order.address.lat, lng: order.address.lng as number }
          : null,
      paymentState: "paid",
      isTakeawayOrDineIn: false,
      awaitingCourier: false,
      isDelivered: false,
      isCancelled: false,
    };
  },
}));

import { Route } from "./orders.$orderId.track";
import { useAuthStore } from "@/features/auth/state/authStore";
import { useOrdersStore } from "@/features/orders/state/ordersStore";

const TrackOrderPage = (Route as unknown as { options: { component: React.ComponentType } }).options
  .component;

const currentUid = () => useAuthStore.getState().user?.id ?? null;

const orderA = (): Order =>
  ({
    id: fixture.orderId,
    shortCode: "BG-AAAAAA",
    status: {
      code: "OUT_FOR_DELIVERY",
      label: "A out for delivery",
      kind: "in_progress",
      terminal: false,
    },
    fulfillment: "delivery",
    store: {
      id: "store-a",
      name: "A Outlet",
      address: "A Store Street",
      phone: "+919000000001",
      lat: 23.01,
      lng: 72.5,
    },
    address: {
      label: "A Home",
      line1: "12 A Lane",
      city: "Surat",
      state: "Gujarat",
      pincode: "395001",
      contactName: "Alice A",
      contactPhone: "+919000000001",
      lat: 23.03,
      lng: 72.52,
    },
    items: [{ lineId: "a-line", name: "A Burger", quantity: 2, unitPrice: 55 }],
    totals: { subtotal: 110, taxes: 1, deliveryFee: 0, grandTotal: 111 },
    payment: { method: "online", label: "Paid Online", status: "paid" },
    delivery: { riderName: "Rider A", riderPhone: "+919111111111" },
    placedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
  }) as unknown as Order;

const orderB = (): Order =>
  ({
    ...orderA(),
    shortCode: "BG-BBBBBB",
    status: {
      code: "OUT_FOR_DELIVERY",
      label: "B out for delivery",
      kind: "in_progress",
      terminal: false,
    },
    store: {
      id: "store-b",
      name: "B Outlet",
      address: "B Store Street",
      phone: "+919000000002",
      lat: 23.02,
      lng: 72.51,
    },
    address: {
      label: "B Home",
      line1: "34 B Boulevard",
      city: "Surat",
      state: "Gujarat",
      pincode: "395002",
      contactName: "Bob B",
      contactPhone: "+919000000002",
      lat: 23.04,
      lng: 72.53,
    },
    items: [{ lineId: "b-line", name: "B Burger", quantity: 1, unitPrice: 222 }],
    totals: { subtotal: 222, taxes: 0, deliveryFee: 0, grandTotal: 222 },
    delivery: { riderName: "Rider B", riderPhone: "+919222222222" },
    placedAt: new Date(Date.now() - 3 * 60_000).toISOString(),
  }) as unknown as Order;

function snapshot(label: string): OrderTrackingSnapshot {
  return {
    orderId: fixture.orderId,
    status: { code: "OUT_FOR_DELIVERY", label, kind: "in_progress", terminal: false },
    steps: [],
    refreshedAt: new Date().toISOString(),
  } as unknown as OrderTrackingSnapshot;
}

const A_MARKERS = ["BG-AAAAAA", "12 A Lane", "Rider A", "+919111111111", "₹111.00"] as const;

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
  await act(async () => root.render(<TrackOrderPage />));
  await flush();
}

async function emitTracking(index: number, snap: OrderTrackingSnapshot) {
  await act(async () => {
    fixture.subscriptions[index]?.listener(snap);
  });
}

const text = () => container.textContent ?? "";

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  fixture.subscriptions.length = 0;
  useOrdersStore.setState({ byId: {}, ids: [], activeOrderId: null });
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
  fixture.getTracking.mockResolvedValue({ success: true, data: null });
  fixture.subscribeTracking.mockImplementation((_id: string, listener: (snap: unknown) => void) => {
    const sub = { listener, stop: vi.fn(), refresh: vi.fn(async () => {}) };
    fixture.subscriptions.push(sub);
    return sub;
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document.body.innerHTML = "";
});

describe("track page across an in-place account switch", () => {
  it("drops the previous account's order and tracking snapshot on a uid change", async () => {
    // The shared device still holds A's cached order when B signs in.
    useOrdersStore.setState({
      byId: { [fixture.orderId]: orderA() },
      ids: [fixture.orderId],
      activeOrderId: null,
    });

    await mount();
    await emitTracking(0, snapshot("A snapshot transit"));

    // Warm-up control: A's data is really on screen before the switch.
    for (const marker of A_MARKERS) expect(text()).toContain(marker);
    expect(text()).toContain("A snapshot transit");
    const receiptToggle = Array.from(container.querySelectorAll("button")).find((button) =>
      (button.textContent ?? "").includes("View Order Receipt"),
    );
    expect(receiptToggle).toBeTruthy();
    await act(async () => receiptToggle!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(receiptToggle!.getAttribute("aria-expanded")).toBe("true");
    expect(text()).toContain("A Burger");
    const aSubscription = fixture.subscriptions[0];
    expect(aSubscription).toBeTruthy();

    // B signs in on the same mounted page. The backend hides A's order.
    await act(async () => {
      useAuthStore.setState({ user: { id: "uid-B", phone: "+910000000002" } });
    });
    await flush();

    for (const marker of A_MARKERS) expect(text()).not.toContain(marker);
    expect(text()).not.toContain("A Burger");
    expect(text()).not.toContain("A snapshot transit");
    expect(text()).not.toContain("A Outlet");
    expect(text()).toContain("Order not found");
    // The old identity's transport is torn down and the hook re-subscribes.
    expect(aSubscription.stop).toHaveBeenCalled();
    expect(fixture.subscribeTracking).toHaveBeenCalledTimes(2);

    // A late delivery on the old subscription must not resurrect A's snapshot.
    await emitTracking(0, snapshot("A late snapshot"));
    expect(text()).not.toContain("A late snapshot");
    for (const marker of A_MARKERS) expect(text()).not.toContain(marker);
  });

  it("loads the new account's own order and tracking after the switch", async () => {
    useOrdersStore.setState({
      byId: { [fixture.orderId]: orderA() },
      ids: [fixture.orderId],
      activeOrderId: null,
    });
    fixture.getOrder.mockImplementation(async () =>
      currentUid() === "uid-A"
        ? { success: true, data: orderA() }
        : { success: true, data: orderB() },
    );

    await mount();
    expect(text()).toContain("BG-AAAAAA");

    await act(async () => {
      useAuthStore.setState({ user: { id: "uid-B", phone: "+910000000002" } });
    });
    await flush();
    await emitTracking(1, snapshot("B snapshot preparing"));

    expect(text()).toContain("BG-BBBBBB");
    expect(text()).toContain("34 B Boulevard");
    expect(text()).toContain("Rider B");
    expect(text()).toContain("+919222222222");
    const bReceiptToggle = Array.from(container.querySelectorAll("button")).find((button) =>
      (button.textContent ?? "").includes("View Order Receipt"),
    );
    await act(async () =>
      bReceiptToggle!.dispatchEvent(new MouseEvent("click", { bubbles: true })),
    );
    expect(text()).toContain("B Burger");
    expect(text()).toContain("₹222.00");
    expect(text()).toContain("B snapshot preparing");
    for (const marker of A_MARKERS) expect(text()).not.toContain(marker);
    expect(text()).not.toContain("A snapshot transit");
  });

  it("keeps the same user's order and live tracking across a token/phone refresh", async () => {
    useOrdersStore.setState({
      byId: { [fixture.orderId]: orderA() },
      ids: [fixture.orderId],
      activeOrderId: null,
    });

    await mount();
    await emitTracking(0, snapshot("A snapshot transit"));
    expect(text()).toContain("BG-AAAAAA");
    expect(text()).toContain("A snapshot transit");
    const subscription = fixture.subscriptions[0];

    // Same uid, refreshed profile fields: this is NOT an identity change.
    await act(async () => {
      useAuthStore.setState({
        accessToken: "refreshed",
        user: { id: "uid-A", phone: "+910000000099" },
      });
    });
    await flush();

    expect(text()).toContain("BG-AAAAAA");
    expect(text()).toContain("12 A Lane");
    expect(text()).toContain("A snapshot transit");
    expect(subscription.stop).not.toHaveBeenCalled();
    expect(fixture.subscribeTracking).toHaveBeenCalledTimes(1);
    expect(fixture.getOrder).toHaveBeenCalledTimes(1);

    // The same subscription still delivers updates.
    await emitTracking(0, snapshot("A kitchen preparing"));
    expect(text()).toContain("A kitchen preparing");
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
