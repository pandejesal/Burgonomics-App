/** @vitest-environment jsdom */
/**
 * W14-R1-F01: a legacy/malformed order document can carry no `status`.
 *
 * The tracking route read `order.status.terminal` / `order.status.code` while
 * rendering a cached order (before any tracking snapshot arrived), so such a
 * doc landed in the error boundary. It must instead render the honest unknown
 * copy. Mounts the real route component; heavy children are stubbed.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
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
    // Standalone mount: the route object normally reads params from the
    // router context, which does not exist outside a <RouterProvider>.
    createFileRoute: (path: string) => (opts: any) => ({
      ...opts,
      options: opts,
      useParams: () => ({ orderId: "ord_malformed" }),
      useSearch: () => ({}),
      _$path: path,
    }),
  };
});

vi.mock("@/features/auth/components/ProtectedRoute", () => ({
  ProtectedRoute: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock("@/shared/layouts/AppShell", () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock("@/shared/hooks/useHydrated", () => ({ useHydrated: () => true }));

vi.mock("@/features/auth/state/authStore", () => ({
  useAuthStore: (selector: (state: { user: { id: string } }) => unknown) =>
    selector({ user: { id: "uid_malformed" } }),
  selectIsAuthenticated: () => true,
}));

vi.mock("@/features/orders", () => ({
  orderRepository: { getOrder: vi.fn() },
  useOrdersStore: (selector: (state: { orders: unknown[] }) => unknown) => selector({ orders: [] }),
  selectOrderById: (id: string) => (state: { orders: Array<{ id: string }> }) =>
    state.orders.find((order) => order.id === id) ?? null,
  useOrderTracking: () => ({
    status: "loading",
    snapshot: null,
    error: null,
    refresh: vi.fn(),
  }),
  CancelOrderDialog: () => null,
}));

vi.mock("@/features/orders/services/ordersService", () => ({
  ordersService: { cancelOrder: vi.fn() },
}));

vi.mock("@/features/orders/hooks/useStorePhone", () => ({
  useStorePhone: () => null,
}));

vi.mock("@/features/tracking", () => ({
  DeliveryStepTracker: () => null,
  LiveOrderMap: () => null,
  RiderContactCard: () => null,
  usePorterLiveTracking: () => ({
    currentStage: 1,
    stageName: "Order placed",
    stageDescription: "",
    isDelivered: false,
    awaitingCourier: false,
    etaMinutes: null,
    paymentState: "paid",
    isTakeawayOrDineIn: false,
    storeLocation: null,
    dropLocation: null,
    riderLocation: null,
    riderName: null,
    riderPhone: null,
    riderVehicleNumber: null,
    partnerName: null,
  }),
}));

import { orderRepository } from "@/features/orders";
import { Route } from "./orders.$orderId.track";
import type { Order } from "@/features/orders";

const malformedOrder = {
  id: "ord_malformed",
  shortCode: "BG-MALFORMED",
  // The finding: a legacy doc with no status at all.
  status: undefined,
  fulfillment: "delivery",
  store: { id: "s1", name: "Burgonomics CG Road", address: "Ahmedabad", phone: "" },
  items: [],
  totals: { subtotal: 0, taxes: 0, deliveryFee: 0, grandTotal: 0 },
  payment: { method: "online", label: "Paid Online", status: "paid" },
  placedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
} as unknown as Order;

describe("TrackOrderPage with a status-less legacy order (W14-R1-F01)", () => {
  beforeEach(() => {
    vi.mocked(orderRepository.getOrder).mockReset();
    vi.mocked(orderRepository.getOrder).mockResolvedValue({
      success: true,
      data: malformedOrder,
    } as any);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  const Page = (Route as unknown as { options: { component: React.ComponentType } }).options
    .component;

  async function mount() {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    // A throw during render rejects this act() (React 19 reports it as an
    // uncaught error), so reaching the assertions below proves the page did
    // not land in the error boundary.
    await act(async () => {
      root.render(<Page />);
    });
    await act(async () => {
      await Promise.resolve();
    });
    return {
      container,
      unmount: async () => {
        await act(async () => {
          root.unmount();
        });
        container.remove();
      },
    };
  }

  it("renders the tracking page instead of the error boundary", async () => {
    const { container, unmount } = await mount();
    expect(container.textContent).toContain("View Order Receipt");
    // No coordinates on this fixture: the honest caption renders, which means
    // the `order.status.terminal` read on the way there did not throw.
    expect(container.textContent).toContain("Live location unavailable");
    // No invented kitchen claim for an unknown status.
    expect(container.textContent).not.toContain("undefined");
    await unmount();
  });

  it("rejects an id-less row without crashing (W16-R1-F03)", async () => {
    vi.mocked(orderRepository.getOrder).mockResolvedValue({
      success: true,
      data: { ...malformedOrder, id: undefined, shortCode: undefined } as any,
    });
    const { container, unmount } = await mount();
    // The route's identity gate refuses a row that cannot be this order;
    // `order.id.slice` used to be the crash once a row got past it.
    expect(container.textContent).toContain("Order not found");
    expect(container.textContent).not.toContain("undefined");
    await unmount();
  });
});
