/** @vitest-environment jsdom */
/**
 * Owner product decision (18 Nov 2026) — customer self-serve cancellation:
 * a customer may cancel in the app while the order is non-terminal, no later
 * than PREPARING (PLACED / ORDER_PLACED / PENDING / CONFIRMED / ACCEPTED /
 * PREPARING — never KITCHEN_PREPARING, which the server leaves unranked and
 * refuses 409), and only BEFORE a rider is assigned. The 60-second clock
 * cutoff is retired. The server still re-checks inside its transaction and a
 * 409 refusal is surfaced verbatim while the page reloads fresh state.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const h = vi.hoisted(() => ({
  loadedOrder: null as { id?: string } | null,
  getOrder: vi.fn(),
  refreshTracking: vi.fn(async () => {}),
  upsert: vi.fn(),
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

vi.mock("leaflet", () => ({
  default: {
    divIcon: () => ({}),
    icon: () => ({}),
    map: () => ({}),
    marker: () => ({}),
    latLng: () => ({}),
    latLngBounds: () => ({ fitBounds: () => {} }),
  },
}));

vi.mock("react-leaflet", () => ({
  MapContainer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  TileLayer: () => null,
  Marker: () => null,
  Polyline: () => null,
  useMap: () => ({ setView: () => {}, fitBounds: () => {} }),
}));

vi.mock("@tanstack/react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-router")>();
  return {
    ...actual,
    createFileRoute: () => (opts: Record<string, unknown>) => ({
      ...opts,
      options: opts,
      useParams: () => ({ orderId: String(h.loadedOrder?.id ?? "ord_policy_1") }),
      useNavigate: () => vi.fn(),
    }),
    useNavigate: () => vi.fn(),
    Link: ({
      to,
      search,
      children,
      ...rest
    }: Record<string, unknown> & { children?: React.ReactNode }) => (
      <a
        href={
          search
            ? `${String(to)}?${new URLSearchParams(search as Record<string, string>).toString()}`
            : String(to)
        }
        {...rest}
      >
        {children}
      </a>
    ),
  };
});

vi.mock("@/features/auth/components/ProtectedRoute", () => ({
  ProtectedRoute: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock("@/shared/layouts/AppShell", () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock("@/shared/hooks/useHydrated", () => ({ useHydrated: () => true }));

vi.mock("@/core/services/haptics", () => ({
  HapticService: { impact: vi.fn(async () => {}), selection: vi.fn(async () => {}) },
}));

vi.mock("@/core/services/audio", () => ({
  AudioService: { playClick: vi.fn(), playSuccess: vi.fn(), playError: vi.fn() },
}));

vi.mock("@/features/orders/services/ordersService", () => ({
  ordersService: { cancelOrder: vi.fn() },
}));

vi.mock("@/features/orders", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/orders")>();
  return {
    ...actual,
    orderRepository: {
      getOrder: h.getOrder,
    },
    useOrdersStore: Object.assign(
      (selector: (state: unknown) => unknown) => selector({ byId: {}, orders: new Map() }),
      { getState: () => ({ upsert: h.upsert }) },
    ),
    useOrderTracking: () => ({
      snapshot: null,
      status: "live",
      refresh: h.refreshTracking,
      error: null,
    }),
  };
});

vi.mock("@/features/tracking", () => ({
  DeliveryStepTracker: () => null,
  LiveOrderMap: () => null,
  RiderContactCard: () => null,
  usePorterLiveTracking: () => ({
    storeLocation: null,
    dropLocation: null,
    riderLocation: null,
    riderName: null,
    isTakeawayOrDineIn: false,
    paymentState: "paid",
  }),
}));

vi.mock("@/features/tracking/components/DeliveryCodeCard", () => ({
  DeliveryCodeCard: () => null,
}));

import { toast } from "sonner";
import { Route, CancellationGraceCard, isOrderCancellableOnClient } from "./orders.$orderId.track";
import { ordersService } from "@/features/orders/services/ordersService";
import type { Order } from "../features/orders";

const Page = (Route as unknown as { options: { component: React.ComponentType } }).options
  .component;

function buildOrder(overrides: Record<string, unknown> = {}): Order {
  return {
    id: "ord_policy_1",
    shortCode: "BG-POL1",
    status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
    fulfillment: "delivery",
    store: { id: "s1", name: "Burgonomics CG Road", phone: "+91 98250 88991" },
    items: [{ name: "Smashed Burger", quantity: 1, unitPrice: 299 }],
    totals: { subtotal: 299, taxes: 15, deliveryFee: 0, grandTotal: 314 },
    payment: { method: "online", label: "Paid Online", status: "paid" },
    placedAt: new Date(Date.now() - 5_000).toISOString(),
    ...overrides,
  } as unknown as Order;
}

function statusOf(code: string) {
  const kind =
    code === "DELIVERED"
      ? "completed"
      : code === "CANCELLED"
        ? "cancelled"
        : code === "PLACED" || code === "ORDER_PLACED" || code === "PENDING" || code === "CONFIRMED"
          ? "upcoming"
          : "in_progress";
  return { code, label: code, kind, terminal: code === "DELIVERED" || code === "CANCELLED" };
}

async function mount(element: React.ReactElement) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(element);
    await Promise.resolve();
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

async function confirmCancel(container: HTMLElement) {
  const button = container.querySelector<HTMLButtonElement>('[data-testid="cancel-order-button"]');
  expect(button, "cancel button present").not.toBeNull();
  await act(async () => {
    button!.click();
  });
  const dialog = document.body.querySelector('[role="dialog"]');
  expect(dialog, "confirm dialog opens").not.toBeNull();
  const confirm = Array.from(dialog!.querySelectorAll("button")).find(
    (b) => b.textContent?.trim() === "Cancel order",
  );
  expect(confirm, "dialog confirm button").toBeTruthy();
  await act(async () => {
    confirm!.click();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("Customer self-serve cancel policy — owner decision 2026-11-18", () => {
  beforeEach(() => {
    vi.mocked(ordersService.cancelOrder).mockReset();
    vi.mocked(toast.success).mockReset();
    vi.mocked(toast.error).mockReset();
    h.getOrder.mockReset();
    h.refreshTracking.mockClear();
    h.upsert.mockReset();
    h.loadedOrder = buildOrder();
    h.getOrder.mockImplementation(async () => ({ success: true, data: h.loadedOrder }));
    vi.mocked(ordersService.cancelOrder).mockImplementation(async (id: string) => ({
      success: true,
      data: {
        ...buildOrder({ id }),
        status: statusOf("CANCELLED") as Order["status"],
      },
    }));
  });

  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = "";
  });

  it("keeps Cancel visible on PREPARING past 60s (2 minutes advanced) when no rider is assigned", async () => {
    vi.useFakeTimers();
    const placedAt = new Date(Date.now()).toISOString();
    const order = buildOrder({
      placedAt,
      status: statusOf("PREPARING") as Order["status"],
    });
    const { container, unmount } = await mount(<CancellationGraceCard order={order} />);

    // Advance past the old 60s cutoff by two full minutes.
    await act(async () => {
      vi.advanceTimersByTime(120_000);
    });
    expect(Date.now() - new Date(placedAt).getTime()).toBeGreaterThanOrEqual(120_000);

    const button = container.querySelector('[data-testid="cancel-order-button"]');
    expect(button).not.toBeNull();
    expect(container.querySelector('[data-testid="call-store-link"]')).toBeNull();
    expect(container.textContent).toContain(
      "Kitchen is preparing your order — you can still cancel before a rider is assigned.",
    );
    expect(container.textContent).not.toMatch(/s remaining|60 seconds/i);
    expect(container.querySelector('[role="progressbar"]')).toBeNull();
    await unmount();
  });

  it("offers Cancel on ACCEPTED and every server-ranked status up to PREPARING", () => {
    for (const code of [
      "PLACED",
      "ORDER_PLACED",
      "PENDING",
      "CONFIRMED",
      "ACCEPTED",
      "PREPARING",
    ]) {
      const order = buildOrder({ status: statusOf(code) as Order["status"] });
      expect(isOrderCancellableOnClient(order), code).toBe(true);
    }
    // Server refuses KITCHEN_PREPARING (unranked) and READY+ with 409.
    for (const code of [
      "KITCHEN_PREPARING",
      "READY",
      "READY_FOR_PICKUP",
      "PICKED_UP",
      "OUT_FOR_DELIVERY",
      "DELIVERED",
      "CANCELLED",
    ]) {
      const order = buildOrder({ status: statusOf(code) as Order["status"] });
      expect(isOrderCancellableOnClient(order), code).toBe(false);
    }
  });

  it("renders Cancel for an ACCEPTED order", async () => {
    const { container, unmount } = await mount(
      <CancellationGraceCard
        order={buildOrder({ status: statusOf("ACCEPTED") as Order["status"] })}
      />,
    );
    expect(container.querySelector('[data-testid="cancel-order-button"]')).not.toBeNull();
    await unmount();
  });

  it.each([
    ["top-level riderName", { riderName: "Asha Patel" }],
    ["top-level riderPhone", { riderPhone: "+919876543210" }],
    ["delivery.riderName", { delivery: { riderName: "Asha Patel" } }],
    ["deliveryStatus driver_allocated", { deliveryStatus: "driver_allocated" }],
    ["deliveryStatus rider_assigned", { deliveryStatus: "rider_assigned" }],
    ["deliveryStatus in_transit", { deliveryStatus: "in_transit" }],
  ])(
    "hides Cancel once rider is assigned via %s (even on PLACED inside 10s)",
    async (_label, extra) => {
      const { container, unmount } = await mount(
        <CancellationGraceCard order={buildOrder(extra)} />,
      );
      expect(container.querySelector('[data-testid="cancel-order-button"]')).toBeNull();
      expect(container.querySelector('[data-testid="call-store-link"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="raise-ticket-link"]')).not.toBeNull();
      await unmount();
    },
  );

  it("does NOT treat a bare booking leg (`dispatched`) or courier brand name as a rider", async () => {
    const { container, unmount } = await mount(
      <CancellationGraceCard
        order={buildOrder({
          deliveryStatus: "dispatched",
          deliveryPartner: { name: "Shadowfax" },
        })}
      />,
    );
    expect(container.querySelector('[data-testid="cancel-order-button"]')).not.toBeNull();
    await unmount();
  });

  it.each(["READY", "READY_FOR_PICKUP", "KITCHEN_PREPARING", "OUT_FOR_DELIVERY"])(
    "hides the Cancel button at status %s",
    async (code) => {
      const { container, unmount } = await mount(
        <CancellationGraceCard order={buildOrder({ status: statusOf(code) as Order["status"] })} />,
      );
      expect(container.querySelector('[data-testid="cancel-order-button"]')).toBeNull();
      await unmount();
    },
  );

  it("shows the support / call-store card (no Cancel button) at READY", async () => {
    const { container, unmount } = await mount(
      <CancellationGraceCard
        order={buildOrder({ status: statusOf("READY") as Order["status"] })}
      />,
    );
    expect(container.querySelector('[data-testid="grace-expired-card"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="call-store-link"]')).not.toBeNull();
    await unmount();
  });

  it("cancels a paid PREPARING order via cancelOrder with honest store-confirmed refund copy", async () => {
    const onOrderCancelled = vi.fn();
    const order = buildOrder({ status: statusOf("PREPARING") as Order["status"] });
    vi.mocked(ordersService.cancelOrder).mockResolvedValue({
      success: true,
      data: {
        ...order,
        status: statusOf("CANCELLED") as Order["status"],
      },
    });

    const { container, unmount } = await mount(
      <CancellationGraceCard order={order} onOrderCancelled={onOrderCancelled} />,
    );
    expect(container.textContent).toContain(
      "Any payment will be refunded once the store confirms.",
    );
    expect(container.textContent).not.toMatch(/instant refund|automatically refunded/i);

    await confirmCancel(container);

    expect(ordersService.cancelOrder).toHaveBeenCalledWith("ord_policy_1");
    expect(toast.success).toHaveBeenCalledWith(
      "Order cancelled. Any payment will be refunded once the store confirms.",
    );
    expect(onOrderCancelled).toHaveBeenCalledWith(
      expect.objectContaining({ status: expect.objectContaining({ code: "CANCELLED" }) }),
    );
    await unmount();
  });

  it("surfaces a server 409 rider-just-assigned refusal verbatim and fires onCancelRefused", async () => {
    const onCancelRefused = vi.fn();
    const serverMessage =
      "A delivery partner is already assigned — please contact the store to cancel this order.";
    vi.mocked(ordersService.cancelOrder).mockResolvedValue({
      success: false,
      error: { code: "ORDER_NOT_CANCELLABLE", message: serverMessage },
    });

    const { container, unmount } = await mount(
      <CancellationGraceCard order={buildOrder()} onCancelRefused={onCancelRefused} />,
    );
    await confirmCancel(container);

    expect(ordersService.cancelOrder).toHaveBeenCalledWith("ord_policy_1");
    expect(container.querySelector('[data-testid="cancel-error"]')?.textContent).toBe(
      serverMessage,
    );
    expect(toast.error).toHaveBeenCalledWith(serverMessage);
    expect(onCancelRefused).toHaveBeenCalledTimes(1);
    expect(
      container.querySelector<HTMLButtonElement>('[data-testid="cancel-order-button"]')?.disabled,
    ).toBe(false);
    await unmount();
  });

  it("page-level 409 reloads order + tracking state and reconciles to rider-assigned (Cancel hidden)", async () => {
    const initial = buildOrder({
      status: statusOf("PREPARING") as Order["status"],
      placedAt: new Date(Date.now() - 180_000).toISOString(),
    });
    const reconciled = buildOrder({
      status: statusOf("PREPARING") as Order["status"],
      riderName: "Rider Assigned Just Now",
      deliveryStatus: "rider_assigned",
    });
    h.loadedOrder = initial;

    const refusal =
      "A delivery partner is already assigned — please contact the store to cancel this order.";
    vi.mocked(ordersService.cancelOrder).mockImplementation(async () => {
      // Server committed rider assignment between render and cancel POST.
      h.loadedOrder = reconciled;
      return {
        success: false,
        error: { code: "ORDER_NOT_CANCELLABLE", message: refusal },
      };
    });
    h.getOrder.mockImplementation(async () => ({ success: true, data: h.loadedOrder }));

    const { container, unmount } = await mount(<Page />);
    expect(h.getOrder).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="cancel-order-button"]')).not.toBeNull();

    await confirmCancel(container);
    // Flush reload effect triggered by retryLoad's reloadToken bump.
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector('[data-testid="cancel-error"]')?.textContent).toBe(refusal);
    expect(h.getOrder.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(h.refreshTracking).toHaveBeenCalled();
    // Reconciled order now carries the assigned rider: Cancel button disappears.
    expect(container.querySelector('[data-testid="cancel-order-button"]')).toBeNull();
    expect(container.querySelector('[data-testid="call-store-link"]')).not.toBeNull();

    await unmount();
  });
});
