/** @vitest-environment jsdom */
/**
 * Regression: (1) a refunded payment marker must outrank a stale snapshot
 * "paid" in the track-route merge; (2) a future placedAt (clock skew) must
 * clamp the cancellation grace countdown to the real 60s window.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({
  loadedOrder: null as unknown as Record<string, unknown>,
  snapshot: null as unknown,
  capturedOrder: null as unknown as { payment?: { status?: unknown } } | null,
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (opts: Record<string, unknown>) => ({
    ...opts,
    options: opts,
    useParams: () => ({ orderId: "ord_regression_1" }),
    useNavigate: () => vi.fn(),
  }),
  useNavigate: () => vi.fn(),
  Link: ({ to, children, ...rest }: any) => (
    <a href={String(to)} {...rest}>
      {children}
    </a>
  ),
}));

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

vi.mock("@/shared/hooks/useHydrated", () => ({ useHydrated: () => true }));

vi.mock("@/core/services/haptics", () => ({
  HapticService: { impact: vi.fn(), selection: vi.fn() },
}));

vi.mock("@/features/orders/services/ordersService", () => ({
  ordersService: { cancelOrder: vi.fn() },
}));

vi.mock("@/features/orders", () => ({
  orderRepository: {
    getOrder: vi.fn(async () => ({ success: true, data: fixture.loadedOrder })),
  },
  useOrdersStore: Object.assign(
    (selector: (state: unknown) => unknown) => selector({ orders: new Map() }),
    { getState: () => ({ upsert: vi.fn() }) },
  ),
  selectOrderById: (id: string) => (state: { orders: Map<string, unknown> }) =>
    state.orders.get(id) ?? null,
  useOrderTracking: () => ({
    snapshot: fixture.snapshot,
    status: "idle",
    refresh: vi.fn(),
    error: null,
  }),
  CancelOrderDialog: () => null,
}));

vi.mock("@/features/tracking", () => ({
  DeliveryStepTracker: () => null,
  LiveOrderMap: () => null,
  RiderContactCard: () => null,
  usePorterLiveTracking: (order: unknown) => {
    fixture.capturedOrder = order as { payment?: { status?: unknown } };
    return {
      storeLocation: null,
      dropLocation: null,
      riderLocation: null,
      riderName: null,
      isTakeawayOrDineIn: false,
      paymentState: "paid",
    };
  },
}));

import { Route, CancellationGraceCard } from "./orders.$orderId.track";
import type { Order } from "../features/orders/models";

const Page = (Route as unknown as { options: { component: React.ComponentType } }).options
  .component;

async function mount(element: React.ReactElement) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(element);
  });
  await act(async () => {});
  return {
    container,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

describe("track regression: payment precedence + grace clamp", () => {
  beforeEach(() => {
    fixture.capturedOrder = null;
    fixture.loadedOrder = {
      id: "ord_regression_1",
      shortCode: "BG-REG1",
      status: { code: "DELIVERED", label: "Delivered", kind: "completed", terminal: true },
      fulfillment: "delivery",
      store: { id: "s1", name: "Burgonomics CG Road", phone: "+91 98250 88991" },
      items: [{ name: "Hero Burger", quantity: 1, unitPrice: 199 }],
      totals: { subtotal: 199, taxes: 10, grandTotal: 199 },
      paymentStatus: "refunded",
      payment: { method: "online", label: "Paid Online", status: "refunded" },
      placedAt: new Date("2026-10-20T10:00:00Z").toISOString(),
    };
    fixture.snapshot = {
      orderId: "ord_regression_1",
      status: { code: "DELIVERED", label: "Delivered", kind: "completed", terminal: true },
      order: {
        id: "ord_regression_1",
        paymentStatus: "paid",
        payment: { method: "online", label: "Paid Online", status: "paid" },
      },
    };
  });

  it("refunded marker wins over a stale snapshot 'paid'", async () => {
    const { unmount } = await mount(<Page />);
    expect(fixture.capturedOrder?.payment?.status).toBe("refunded");
    await unmount();
  });

  it("future placedAt clamps grace to 60s remaining (aria + bar within max)", async () => {
    const order = {
      id: "ord_regression_1",
      shortCode: "BG-REG1",
      status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
      fulfillment: "delivery",
      store: { id: "s1", name: "Burgonomics CG Road", phone: "+91 98250 88991" },
      items: [{ name: "Hero Burger", quantity: 1, unitPrice: 199 }],
      totals: { subtotal: 199, taxes: 10, grandTotal: 199 },
      payment: { method: "online", label: "Pay Online", status: "failed" },
      placedAt: new Date(Date.now() + 30_000).toISOString(),
    } as unknown as Order;

    const { container, unmount } = await mount(<CancellationGraceCard order={order} />);
    expect(container.textContent).toContain("Cancellation Grace Period: 60s remaining");
    const bar = container.querySelector('[role="progressbar"]');
    expect(bar?.getAttribute("aria-valuenow")).toBe("60");
    expect(bar?.getAttribute("aria-valuemax")).toBe("60");
    expect((bar?.firstElementChild as HTMLElement | null)?.style.width).toBe("100%");
    await unmount();
  });
});
