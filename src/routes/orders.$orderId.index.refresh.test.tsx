/** @vitest-environment jsdom */
/**
 * Order details: the order and the tracking timeline must describe the SAME
 * server state.
 *
 * The page used to read `getOrder` (session cache, no server read) and
 * `getTracking` (which refreshes the server copy into that cache) in parallel,
 * so the badge/items/totals came from the stale copy while the timeline came
 * from the fresh one. These mount the REAL route and pin that the order is
 * read AFTER the tracking refresh, and that the visible refresh action
 * re-reads both.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({
  orderId: "ord_fresh_1",
  trackingRead: false,
  getOrder: vi.fn(),
  getTracking: vi.fn(),
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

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
    useNavigate: () => vi.fn(),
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
      useNavigate: () => vi.fn(),
      _$path: path,
    }),
  };
});

vi.mock("@/features/auth/components/ProtectedRoute", () => ({
  ProtectedRoute: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock("@/shared/layouts/AppShell", () => ({
  AppShell: ({
    children,
    rightSlot,
  }: {
    children: React.ReactNode;
    rightSlot?: React.ReactNode;
  }) => (
    <div>
      {rightSlot}
      {children}
    </div>
  ),
}));

vi.mock("@/features/orders/repositories/OrderRepository", () => ({
  orderRepository: {
    getOrder: fixture.getOrder,
    getTracking: fixture.getTracking,
    buildShareMessage: vi.fn(),
    buildTrackUrl: vi.fn(),
    getOrderForReceipt: vi.fn(async () => null),
    cancelOrder: vi.fn(),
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
import { useOrdersStore } from "@/features/orders/state/ordersStore";
import { Route } from "./orders.$orderId.index";
import type { Order } from "@/features/orders";

const buildOrder = (overrides: Record<string, unknown> = {}) =>
  ({
    id: fixture.orderId,
    shortCode: "BG-FRESH1",
    status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
    fulfillment: "delivery",
    store: { id: "s1", name: "Burgonomics CG Road", address: "Ahmedabad" },
    items: [
      {
        id: "p1",
        lineId: "l1",
        name: "Smashed Burger",
        quantity: 1,
        unitPrice: 299,
        customizations: [],
      },
    ],
    totals: { subtotal: 299, taxes: 0, deliveryFee: 0, grandTotal: 299 },
    payment: { method: "online", label: "Paid Online", status: "pending" },
    placedAt: new Date().toISOString(),
    ...overrides,
  }) as unknown as Order;

const freshOrder = () =>
  buildOrder({
    status: {
      code: "KITCHEN_PREPARING",
      label: "Grilling in kitchen",
      kind: "in_progress",
      terminal: false,
    },
    payment: { method: "online", label: "Paid Online", status: "paid" },
    totals: { subtotal: 299, taxes: 10, deliveryFee: 30, grandTotal: 339 },
  });

const tracking = () => ({
  orderId: fixture.orderId,
  status: {
    code: "KITCHEN_PREPARING",
    label: "Grilling in kitchen",
    kind: "in_progress",
    terminal: false,
  },
  steps: [
    { code: "PLACED", title: "Order received", state: "completed" },
    { code: "KITCHEN_PREPARING", title: "Grilling in kitchen", state: "current" },
  ],
  refreshedAt: new Date().toISOString(),
});

const Page = (Route as unknown as { options: { component: React.ComponentType } }).options
  .component;

async function mount() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<Page />);
  });
  for (let tick = 0; tick < 4; tick += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
  return {
    container,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

describe("OrderDetailsPage — fresh read after tracking refresh", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fixture.trackingRead = false;
    useOrdersStore.setState({ byId: {}, ids: [], activeOrderId: null });
    vi.mocked(orderRepository.getTracking).mockImplementation(async () => {
      fixture.trackingRead = true;
      return { success: true, data: tracking() } as any;
    });
    // The repository's order read is a cache read: it only answers fresh once
    // the tracking refresh has written the server copy.
    vi.mocked(orderRepository.getOrder).mockImplementation(
      async () =>
        ({ success: true, data: fixture.trackingRead ? freshOrder() : buildOrder() }) as any,
    );
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("badge, totals and timeline all come from the post-refresh order", async () => {
    const { container, unmount } = await mount();

    const text = container.textContent ?? "";
    // Both the badge and the timeline show the fresh status…
    expect(text).toContain("Grilling in kitchen");
    // …and the badge no longer paints the stale cached status, while the
    // price summary carries the fresh server total.
    expect(text).not.toContain("Order placed");
    expect(text).toContain("₹339.00");

    // The order read was issued after tracking refreshed the cache.
    expect(fixture.trackingRead).toBe(true);
    const trackingCall = vi.mocked(orderRepository.getTracking).mock.invocationCallOrder[0]!;
    const orderCall = vi.mocked(orderRepository.getOrder).mock.invocationCallOrder[0]!;
    expect(trackingCall).toBeLessThan(orderCall);
    await unmount();
  });

  it("the visible refresh action re-reads tracking and the order", async () => {
    const { container, unmount } = await mount();
    expect(orderRepository.getTracking).toHaveBeenCalledTimes(1);
    expect(orderRepository.getOrder).toHaveBeenCalledTimes(1);

    const refresh = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh order details"]',
    );
    expect(refresh).not.toBeNull();
    await act(async () => {
      refresh!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    for (let tick = 0; tick < 4; tick += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }

    expect(orderRepository.getTracking).toHaveBeenCalledTimes(2);
    expect(orderRepository.getOrder).toHaveBeenCalledTimes(2);
    await unmount();
  });

  it("keeps the cached order but says the live/timeline read failed", async () => {
    useOrdersStore.setState({
      byId: { [fixture.orderId]: buildOrder() },
      ids: [fixture.orderId],
      activeOrderId: null,
    });
    vi.mocked(orderRepository.getTracking).mockResolvedValue({
      success: false,
      error: { code: "NETWORK", message: "Backend unreachable." },
    } as any);

    const { container, unmount } = await mount();

    expect(container.textContent).toContain("BG-FRESH1");
    expect(container.textContent).not.toContain("Order not found");
    const notice = container.querySelector('[data-testid="order-refresh-notice"]');
    expect(notice).not.toBeNull();
    expect(notice!.textContent).toContain("We couldn't reach our servers. Please try again.");
    await unmount();
  });

  it("shows the refresh notice when getTracking succeeds with refreshFailed: true", async () => {
    useOrdersStore.setState({
      byId: { [fixture.orderId]: buildOrder() },
      ids: [fixture.orderId],
      activeOrderId: null,
    });
    vi.mocked(orderRepository.getTracking).mockResolvedValue({
      success: true,
      data: { steps: [], etaMinutes: 25, refreshFailed: true },
    } as any);

    const { container, unmount } = await mount();

    const notice = container.querySelector('[data-testid="order-refresh-notice"]');
    expect(notice).not.toBeNull();
    expect(notice!.textContent).toContain("Live status couldn't be refreshed");
    await unmount();
  });
});
