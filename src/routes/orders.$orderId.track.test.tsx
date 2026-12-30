/** @vitest-environment jsdom */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";

// React act() needs this flag outside of Jest.
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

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
  MapContainer: ({ children }: any) => <div className="leaflet-map-mock">{children}</div>,
  TileLayer: () => null,
  Marker: () => null,
  Polyline: () => null,
  useMap: () => ({ setView: () => {}, fitBounds: () => {} }),
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

// The card links through TanStack Router but mounts standalone here;
// TanStack's Link dereferences the router, so stub it with a plain anchor
// that still resolves the `search` object into query params.
vi.mock("@tanstack/react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-router")>();
  return {
    ...actual,
    Link: ({
      to,
      search,
      className,
      children,
      ...rest
    }: {
      to: string;
      search?: Record<string, string>;
      className?: string;
      children?: React.ReactNode;
    }) => (
      <a
        href={search ? `${to}?${new URLSearchParams(search).toString()}` : String(to)}
        className={className}
        {...rest}
      >
        {children}
      </a>
    ),
  };
});

vi.mock("@/features/orders/services/ordersService", () => ({
  ordersService: { cancelOrder: vi.fn() },
}));

import { getTrackingStateFromOrder } from "../features/tracking/hooks/usePorterLiveTracking";
import { LiveOrderMap } from "../features/tracking/components/LiveOrderMap";
import { DeliveryStepTracker } from "../features/tracking/components/DeliveryStepTracker";
import { CancellationGraceCard } from "./orders.$orderId.track";
import { ordersService } from "@/features/orders/services/ordersService";
import { APP } from "@/core/constants/app";
import { toast } from "sonner";
import type { Order } from "../features/orders";

describe("Prompt 26: Live Order Tracking & Porter GPS Map Suite", () => {
  describe("1. 4-Stage Stepper State Mapping", () => {
    it("maps ORDER_PLACED status code to Stage 1", () => {
      const order = {
        id: "ord_101",
        status: { code: "ORDER_PLACED", label: "Order Placed", kind: "upcoming", terminal: false },
        fulfillment: "delivery",
        payment: { status: "paid" },
      } as unknown as Order;

      const state = getTrackingStateFromOrder(order);
      expect(state.currentStage).toBe(1);
      expect(state.stageName).toBe("Order placed — awaiting kitchen confirmation");
      expect(state.stageDescription).not.toContain("acknowledge");
      expect(state.awaitingCourier).toBe(false);
      // ETA comes from order.estimatedAt only — this order has none.
      expect(state.etaMinutes).toBeNull();
    });

    it("does not claim kitchen acknowledgement for a paid PLACED order", () => {
      const order = {
        id: "ord_100",
        status: { code: "PLACED", label: "Placed", kind: "upcoming", terminal: false },
        fulfillment: "delivery",
        payment: { status: "paid" },
      } as unknown as Order;

      const state = getTrackingStateFromOrder(order);
      expect(state.currentStage).toBe(1);
      expect(state.stageName).toBe("Order placed — awaiting kitchen confirmation");
      expect(state.stageDescription).not.toContain("acknowledge");
    });

    it("maps KITCHEN_PREPARING status code to Stage 2 with Grilling status", () => {
      const order = {
        id: "ord_102",
        status: {
          code: "KITCHEN_PREPARING",
          label: "Grilling",
          kind: "in_progress",
          terminal: false,
        },
        fulfillment: "delivery",
        payment: { status: "paid" },
      } as unknown as Order;

      const state = getTrackingStateFromOrder(order);
      expect(state.currentStage).toBe(2);
      expect(state.stageName).toBe("Preparing your order");
      expect(state.stageDescription).toBe("The kitchen is preparing your burgers.");
      // No hardcoded stage countdown — null without a real estimate.
      expect(state.etaMinutes).toBeNull();
    });

    it("maps OUT_FOR_DELIVERY status code to Stage 3 with active Porter rider", () => {
      const order = {
        id: "ord_103",
        status: {
          code: "OUT_FOR_DELIVERY",
          label: "Out for Delivery",
          kind: "in_progress",
          terminal: false,
        },
        fulfillment: "delivery",
        payment: { status: "paid" },
        delivery: {
          riderName: "Vikram Rathore",
          riderPhone: "+91 98250 88991",
          riderVehicleNumber: "GJ-01-AB-1234",
        },
      } as unknown as Order;

      const state = getTrackingStateFromOrder(order);
      expect(state.currentStage).toBe(3);
      // No courier named on the order: neutral copy, never a provider brand.
      expect(state.stageName).toBe("Out for Delivery");
      expect(state.partnerName).toBe("Delivery partner");
      expect(state.riderName).toBe("Vikram Rathore");
      expect(state.riderPhone).toBe("+91 98250 88991");
      expect(state.riderVehicleNumber).toBe("GJ-01-AB-1234");
    });

    it("maps READY_FOR_PICKUP without a courier to packed but not dispatched", () => {
      const order = {
        id: "ord_105",
        status: {
          code: "READY_FOR_PICKUP",
          label: "Ready for pickup",
          kind: "in_progress",
          terminal: false,
        },
        fulfillment: "delivery",
        payment: { status: "paid" },
      } as unknown as Order;

      const state = getTrackingStateFromOrder(order);
      expect(state.currentStage).toBe(3);
      expect(state.stageName).toBe("Packed & awaiting courier");
      expect(state.stageDescription).toBe("Ready at outlet; courier not dispatched.");
      expect(state.awaitingCourier).toBe(true);
      expect(state.stageName).not.toContain("Out for Delivery");
    });

    it("keeps an assigned rider at the ready stage until dispatch, not out for delivery", () => {
      const order = {
        id: "ord_106",
        status: {
          code: "READY_FOR_PICKUP",
          label: "Ready for pickup",
          kind: "in_progress",
          terminal: false,
        },
        fulfillment: "delivery",
        payment: { status: "paid" },
        delivery: { riderName: "Vikram Rathore" },
      } as unknown as Order;

      const state = getTrackingStateFromOrder(order);
      expect(state.awaitingCourier).toBe(true);
      expect(state.stageName).toBe("Packed & awaiting courier");
      expect(state.stageDescription).not.toContain("en-route");
    });

    it("reserves out-for-delivery copy for dispatch statuses", () => {
      const order = {
        id: "ord_107",
        status: {
          code: "OUT_FOR_DELIVERY",
          label: "Out for Delivery",
          kind: "in_progress",
          terminal: false,
        },
        fulfillment: "delivery",
        payment: { status: "paid" },
      } as unknown as Order;

      const dispatched = getTrackingStateFromOrder(order);
      expect(dispatched.currentStage).toBe(3);
      expect(dispatched.awaitingCourier).toBe(false);
      expect(dispatched.stageName).toBe("Out for Delivery");

      const inTransit = getTrackingStateFromOrder({
        ...order,
        status: { ...order.status, code: "IN_TRANSIT" },
      } as unknown as Order);
      expect(inTransit.currentStage).toBe(3);
      expect(inTransit.awaitingCourier).toBe(false);
      expect(inTransit.stageName).toBe("Out for Delivery");
    });

    it("names the courier the order actually carries", () => {
      const order = {
        id: "ord_103b",
        status: {
          code: "OUT_FOR_DELIVERY",
          label: "Out for Delivery",
          kind: "in_progress",
          terminal: false,
        },
        fulfillment: "delivery",
        payment: { status: "paid" },
        deliveryPartner: { name: "Borzo" },
      } as unknown as Order;

      const state = getTrackingStateFromOrder(order);
      expect(state.stageName).toBe("Out for Delivery with Borzo");
      expect(state.stageDescription).toContain("Borzo");
      expect(state.partnerName).toBe("Borzo");
    });

    it("maps DELIVERED status code to Stage 4 Complete", () => {
      const order = {
        id: "ord_104",
        status: { code: "DELIVERED", label: "Delivered", kind: "completed", terminal: true },
        fulfillment: "delivery",
        payment: { status: "paid" },
      } as unknown as Order;

      const state = getTrackingStateFromOrder(order);
      expect(state.currentStage).toBe(4);
      expect(state.isDelivered).toBe(true);
      expect(state.stageDescription).toBe("Your order was handed over. Thanks for ordering.");
      // A delivered order without an estimate has no ETA to report.
      expect(state.etaMinutes).toBeNull();
    });
  });

  describe("2. Takeaway vs Delivery Mode Handling", () => {
    it("switches stage 3 to Counter Pickup ready state for takeaway orders", () => {
      const order = {
        id: "ord_201",
        status: { code: "READY", label: "Ready", kind: "in_progress", terminal: false },
        fulfillment: "takeaway",
        payment: { status: "paid" },
      } as unknown as Order;

      const state = getTrackingStateFromOrder(order);
      expect(state.isTakeawayOrDineIn).toBe(true);
      expect(state.currentStage).toBe(3);
      expect(state.stageName).toBe("Packed & ready for counter pickup");
      expect(state.awaitingCourier).toBe(false);
    });
  });

  describe("3. Coordinate Sanity & Geocoding", () => {
    it("returns null coordinates instead of fabricating defaults when coordinates are missing", () => {
      const order = {
        id: "ord_301",
        status: { code: "ORDER_PLACED", label: "Placed", kind: "upcoming", terminal: false },
        payment: { status: "paid" },
      } as unknown as Order;

      const state = getTrackingStateFromOrder(order);
      expect(state.storeLocation).toBeNull();
      expect(state.dropLocation).toBeNull();
    });

    it("keeps real outlet and address coordinates when the order provides them", () => {
      const order = {
        id: "ord_302",
        status: {
          code: "OUT_FOR_DELIVERY",
          label: "Out for Delivery",
          kind: "in_progress",
          terminal: false,
        },
        fulfillment: "delivery",
        payment: { status: "paid" },
        store: { id: "s1", name: "Burgonomics CG Road", lat: 23.0131, lng: 72.5085 },
        address: { label: "Home", line1: "5 River Side", lat: 23.0338, lng: 72.5262 },
      } as unknown as Order;

      const state = getTrackingStateFromOrder(order);
      expect(state.storeLocation).toEqual({ lat: 23.0131, lng: 72.5085 });
      expect(state.dropLocation).toEqual({ lat: 23.0338, lng: 72.5262 });
      // GPS absent → no rider pin source, ever.
      expect(state.riderLocation).toBeNull();
    });
  });

  describe("4. Honest map rendering (P1-2)", () => {
    const noCoordsOrder = {
      id: "ord_401",
      status: {
        code: "OUT_FOR_DELIVERY",
        label: "Out for Delivery",
        kind: "in_progress",
        terminal: false,
      },
      fulfillment: "delivery",
      payment: { status: "paid" },
      store: { id: "s1", name: "Burgonomics CG Road" },
    } as unknown as Order;

    const withCoordsOrder = {
      id: "ord_402",
      status: {
        code: "OUT_FOR_DELIVERY",
        label: "Out for Delivery",
        kind: "in_progress",
        terminal: false,
      },
      fulfillment: "delivery",
      payment: { status: "paid" },
      store: { id: "s1", name: "Burgonomics CG Road", lat: 23.0131, lng: 72.5085 },
      address: { label: "Home", line1: "5 River Side", lat: 23.0338, lng: 72.5262 },
    } as unknown as Order;

    it("renders no map and no Google Maps link when coordinates are null", () => {
      const state = getTrackingStateFromOrder(noCoordsOrder);
      expect(state.storeLocation).toBeNull();
      expect(state.dropLocation).toBeNull();

      const html = renderToStaticMarkup(<LiveOrderMap tracking={state} />);
      expect(html).toBe("");
      expect(html).not.toContain("google.com/maps");
      expect(html).not.toContain("Open in Google Maps");
    });

    it("renders no rider pin or GPS chip when riderLocation is null", () => {
      const state = getTrackingStateFromOrder(withCoordsOrder);
      expect(state.storeLocation).not.toBeNull();
      expect(state.dropLocation).not.toBeNull();
      expect(state.riderLocation).toBeNull();

      const html = renderToStaticMarkup(<LiveOrderMap tracking={state} />);
      // Real route still renders — honestly labeled.
      expect(html).not.toBe("");
      expect(html).toContain("Straight-line overview — not the courier route");
      expect(html).not.toContain("Route overview");
      expect(html).not.toContain("Live Porter Courier GPS");
      expect(html).not.toContain("rider-pin");
      expect(html).not.toContain("Porter En-Route");
      expect(html).not.toContain("Porter Live Radar");
      // Directions link: kitchen branch pickup is the ORIGIN, the customer's
      // delivery address is the DESTINATION (the drawn line is straight only).
      expect(html).toContain("origin=23.0131,72.5085");
      expect(html).toContain("destination=23.0338,72.5262");
    });

    it("labels a READY-for-pickup order as packed and awaiting a courier", () => {
      const order = {
        id: "ord_405",
        status: {
          code: "READY_FOR_PICKUP",
          label: "Ready for pickup",
          kind: "in_progress",
          terminal: false,
        },
        fulfillment: "delivery",
        payment: { status: "paid" },
        store: { id: "s1", name: "Burgonomics CG Road", lat: 23.0131, lng: 72.5085 },
        address: { label: "Home", line1: "5 River Side", lat: 23.0338, lng: 72.5262 },
      } as unknown as Order;

      const html = renderToStaticMarkup(
        <LiveOrderMap tracking={getTrackingStateFromOrder(order)} />,
      );
      // Static markup escapes the ampersand, so check both the wire form and
      // the decoded copy the customer actually reads.
      expect(html).toContain("Packed &amp; awaiting courier");
      expect(html.replace(/&amp;/g, "&")).toContain("Packed & awaiting courier");
      expect(html).not.toContain("Out for delivery — courier details appear after dispatch");
    });

    it("routes from the kitchen branch to the customer address", () => {
      const state = getTrackingStateFromOrder(withCoordsOrder);
      // Real delivery address coordinates become the route destination.
      expect(state.dropLocation).toEqual({ lat: 23.0338, lng: 72.5262 });

      const html = renderToStaticMarkup(<LiveOrderMap tracking={state} />);
      const originIdx = html.indexOf("origin=23.0131,72.5085");
      const destIdx = html.indexOf("destination=23.0338,72.5262");
      expect(originIdx).toBeGreaterThan(-1);
      // Origin precedes destination in the href.
      expect(destIdx).toBeGreaterThan(originIdx);
    });

    it("sends no origin for takeaway, where the drop point IS the outlet", () => {
      const order = {
        id: "ord_404",
        status: { code: "READY", label: "Ready", kind: "in_progress", terminal: false },
        fulfillment: "takeaway",
        payment: { status: "paid" },
        store: { id: "s1", name: "Burgonomics CG Road", lat: 23.0131, lng: 72.5085 },
      } as unknown as Order;

      const html = renderToStaticMarkup(
        <LiveOrderMap tracking={getTrackingStateFromOrder(order)} />,
      );
      expect(html).not.toContain("origin=");
      expect(html).toContain("destination=23.0131,72.5085");
    });

    it("renders a rider pin and GPS chip only when the backend supplied rider GPS", () => {
      const state = getTrackingStateFromOrder(withCoordsOrder);
      const withGps = {
        ...state,
        riderLocation: { lat: 23.02, lng: 72.515 },
        riderName: "Vikram Rathore",
      };

      const html = renderToStaticMarkup(<LiveOrderMap tracking={withGps} />);
      expect(html).toContain("rider-pin");
      expect(html).toContain("Delivery partner live tracking");
    });

    it("labels the GPS chip with the order's real courier name", () => {
      const state = getTrackingStateFromOrder({
        ...(withCoordsOrder as unknown as Record<string, unknown>),
        deliveryPartner: { name: "Shadowfax" },
      } as unknown as Order);
      const html = renderToStaticMarkup(
        <LiveOrderMap tracking={{ ...state, riderLocation: { lat: 23.02, lng: 72.515 } }} />,
      );
      expect(html).toContain("Shadowfax live tracking");
      expect(html).not.toContain("Porter");
    });

    it("keeps the takeaway map when the outlet coordinates are real", () => {
      const order = {
        id: "ord_403",
        status: { code: "READY", label: "Ready", kind: "in_progress", terminal: false },
        fulfillment: "takeaway",
        payment: { status: "paid" },
        store: { id: "s1", name: "Burgonomics CG Road", lat: 23.0131, lng: 72.5085 },
      } as unknown as Order;

      const state = getTrackingStateFromOrder(order);
      // The outlet is the pickup destination — no invented drop point.
      expect(state.dropLocation).toEqual({ lat: 23.0131, lng: 72.5085 });

      const html = renderToStaticMarkup(<LiveOrderMap tracking={state} />);
      expect(html).not.toBe("");
      expect(html).toContain("Outlet Directions Map");
      expect(html).toContain("destination=23.0131,72.5085");
      expect(html).not.toContain("rider-pin");
    });
  });

  describe("5. ETA derivation from order.estimatedAt", () => {
    it("returns null when the order carries no estimatedAt", () => {
      const order = {
        id: "ord_501",
        status: {
          code: "KITCHEN_PREPARING",
          label: "Grilling",
          kind: "in_progress",
          terminal: false,
        },
        fulfillment: "delivery",
        payment: { status: "paid" },
      } as unknown as Order;

      expect(getTrackingStateFromOrder(order).etaMinutes).toBeNull();
    });

    it("derives minutes remaining from the real estimatedAt timestamp", () => {
      const order = {
        id: "ord_502",
        status: {
          code: "KITCHEN_PREPARING",
          label: "Grilling",
          kind: "in_progress",
          terminal: false,
        },
        fulfillment: "delivery",
        payment: { status: "paid" },
        estimatedAt: new Date(Date.now() + 30 * 60_000).toISOString(),
      } as unknown as Order;

      const eta = getTrackingStateFromOrder(order).etaMinutes;
      expect(eta).toBeGreaterThanOrEqual(29);
      expect(eta).toBeLessThanOrEqual(30);
    });
  });

  describe("6. Tracker honesty (P1-2)", () => {
    it("shows 'Estimate unavailable' instead of a countdown when ETA is null", () => {
      const order = {
        id: "ord_601",
        status: {
          code: "KITCHEN_PREPARING",
          label: "Grilling",
          kind: "in_progress",
          terminal: false,
        },
        fulfillment: "delivery",
        payment: { status: "paid" },
      } as unknown as Order;

      const html = renderToStaticMarkup(
        <DeliveryStepTracker tracking={getTrackingStateFromOrder(order)} />,
      );
      expect(html).toContain("Estimate unavailable");
      expect(html).not.toContain("mins");
    });

    it("does not assert a courier exists at stage 3 before dispatch assigns one", () => {
      const order = {
        id: "ord_602",
        status: {
          code: "OUT_FOR_DELIVERY",
          label: "Out for Delivery",
          kind: "in_progress",
          terminal: false,
        },
        fulfillment: "delivery",
        payment: { status: "paid" },
      } as unknown as Order;

      const html = renderToStaticMarkup(
        <DeliveryStepTracker tracking={getTrackingStateFromOrder(order)} />,
      );
      expect(html).toContain("courier details appear after dispatch");
      expect(html).not.toContain("With Courier");
      expect(html).not.toContain("Porter 2-wheeler courier is en-route");
    });

    it("keeps courier copy when the order actually names a rider", () => {
      const order = {
        id: "ord_603",
        status: {
          code: "OUT_FOR_DELIVERY",
          label: "Out for Delivery",
          kind: "in_progress",
          terminal: false,
        },
        fulfillment: "delivery",
        payment: { status: "paid" },
        delivery: { riderName: "Vikram Rathore", riderPhone: "+91 98250 88991" },
      } as unknown as Order;

      const html = renderToStaticMarkup(
        <DeliveryStepTracker tracking={getTrackingStateFromOrder(order)} />,
      );
      expect(html).toContain("With Courier");
      expect(html).not.toContain("courier details appear after dispatch");
    });
  });
});

describe("7. Customer Self-Serve Cancellation Window (owner policy 2026-11-18)", () => {
  const buildOrder = (overrides: Record<string, unknown> = {}) =>
    ({
      id: "ord_grace_1",
      shortCode: "BG-GRACE1",
      status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
      fulfillment: "delivery",
      store: { id: "s1", name: "Burgonomics CG Road", phone: "+91 98250 88991" },
      items: [{ name: "Smashed Burger", quantity: 1, unitPrice: 299 }],
      totals: { subtotal: 349, taxes: 50, deliveryFee: 0, grandTotal: 349 },
      payment: { method: "online", label: "Paid Online", status: "paid" },
      placedAt: new Date(Date.now() - 10_000).toISOString(),
      ...overrides,
    }) as unknown as Order;

  async function mount(element: React.ReactElement) {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(element);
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

  beforeEach(() => {
    vi.mocked(ordersService.cancelOrder).mockReset();
    vi.mocked(toast.success).mockReset();
    vi.mocked(toast.error).mockReset();
    vi.mocked(ordersService.cancelOrder).mockImplementation(async (id: string) => ({
      success: true,
      data: {
        ...buildOrder({ id }),
        status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
      },
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders stage-based cancellation copy (no countdown bar) on a PLACED order", async () => {
    // Owner policy 2026-11-18: replaces the 60s countdown heading/bar with the
    // stage-based rider-assignment window.
    const { container, unmount } = await mount(<CancellationGraceCard order={buildOrder()} />);

    expect(container.textContent).toContain("You can cancel this order until a rider is assigned.");
    expect(container.textContent).not.toContain("Cancellation Grace Period");
    expect(container.querySelector('[role="progressbar"]')).toBeNull();
    expect(container.querySelector('[data-testid="cancel-order-button"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="call-store-link"]')).toBeNull();
    await unmount();
  });

  it("opens the confirm dialog, cancels via the service, and names the store-confirmed refund on a paid order", async () => {
    const onOrderCancelled = vi.fn();
    const { container, unmount } = await mount(
      <CancellationGraceCard order={buildOrder()} onOrderCancelled={onOrderCancelled} />,
    );

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="cancel-order-button"]')!.click();
    });

    // No native confirm: the dialog names the store-confirmed refund.
    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain("Your payment will be refunded once the store confirms");
    const confirm = Array.from(dialog!.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Cancel order",
    );
    expect(confirm, "dialog confirm button").toBeTruthy();
    await act(async () => confirm!.click());
    await act(async () => {});

    expect(ordersService.cancelOrder).toHaveBeenCalledWith("ord_grace_1");
    // REFUND TRUTH: the client never initiates a refund (cancelOrder writes
    // only the CANCELLED status), and the server queues a PENDING refund that
    // staff must approve — so a paid order always names the store
    // confirmation instead of promising an automatic refund.
    expect(toast.success).toHaveBeenCalledWith(
      "Order cancelled. Any payment will be refunded once the store confirms.",
    );
    // Route reloads with the CANCELLED order the service returned.
    expect(onOrderCancelled).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "ord_grace_1",
        status: expect.objectContaining({ code: "CANCELLED" }),
      }),
    );
    await unmount();
  });

  it("keeps naming the store-confirmed refund when the order itself records a refunded payment", async () => {
    // The route reads the refund marker from the CANCELLED doc the SERVICE
    // returns — server-written truth, not the locally mounted prop.
    vi.mocked(ordersService.cancelOrder).mockImplementation(async (id: string) => ({
      success: true,
      data: {
        ...buildOrder({ id }),
        payment: { method: "online", label: "Paid Online", status: "refunded" },
        status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
      },
    }));
    const { container, unmount } = await mount(
      <CancellationGraceCard
        order={buildOrder({
          payment: { method: "online", label: "Paid Online", status: "refunded" },
        })}
      />,
    );

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="cancel-order-button"]')!.click();
    });
    const dialog = document.body.querySelector('[role="dialog"]');
    const confirm = Array.from(dialog!.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Cancel order",
    );
    await act(async () => confirm!.click());
    await act(async () => {});

    expect(toast.success).toHaveBeenCalledWith(
      "Order cancelled. Any payment will be refunded once the store confirms.",
    );
    await unmount();
  });

  it("does not cancel when the customer dismisses the confirmation", async () => {
    const { container, unmount } = await mount(<CancellationGraceCard order={buildOrder()} />);

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="cancel-order-button"]')!.click();
    });
    // Dismissing the dialog (Keep order) never reaches the service.
    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog, "confirm dialog opens").not.toBeNull();
    const keep = Array.from(dialog!.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Keep order",
    );
    await act(async () => keep!.click());
    await act(async () => {});

    expect(ordersService.cancelOrder).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    await unmount();
  });

  it("keeps Cancel available on a PLACED order even after 61 seconds", async () => {
    // Owner policy 2026-11-18: the 60s timer no longer closes the window.
    const { container, unmount } = await mount(
      <CancellationGraceCard
        order={buildOrder({ placedAt: new Date(Date.now() - 61_000).toISOString() })}
      />,
    );
    expect(container.querySelector('[data-testid="cancel-order-button"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="call-store-link"]')).toBeNull();
    await unmount();
  });

  it("switches to 'Call Store' once a delivery rider is assigned", async () => {
    // Owner policy 2026-11-18: rider assignment — not elapsed seconds — closes
    // self-serve cancellation.
    const { container, unmount } = await mount(
      <CancellationGraceCard order={buildOrder({ riderName: "Asha Patel" })} />,
    );

    expect(container.querySelector('[data-testid="cancel-order-button"]')).toBeNull();
    const callStore = container.querySelector('[data-testid="call-store-link"]');
    expect(callStore?.getAttribute("href")).toBe("tel:+91 98250 88991");
    expect(callStore?.textContent).toContain("Need changes? Call Store");
    // W5-R1-F1: the franchise-enquiries WhatsApp line is NOT order support and
    // must never render on the tracking surface.
    expect(container.querySelector('[data-testid="whatsapp-support-link"]')).toBeNull();
    expect(container.innerHTML).not.toContain("wa.me");
    expect(container.textContent).not.toMatch(/whatsapp/i);
    await unmount();
  });

  it("offers the in-app ticket and the monitored mailbox once the window closes (W5-R1-F1)", async () => {
    // Closed via rider assignment (owner policy 2026-11-18), not a 60s clock.
    const { container, unmount } = await mount(
      <CancellationGraceCard order={buildOrder({ deliveryStatus: "rider_assigned" })} />,
    );

    const ticket = container.querySelector('[data-testid="raise-ticket-link"]');
    expect(ticket?.textContent).toContain("Raise Support Ticket");
    // Deep link carries the order context so the ticket can be traced at once.
    expect(ticket?.getAttribute("href")).toBe("/support?topic=order&orderId=ord_grace_1");

    // The written channel is the monitored mailbox from APP, not the
    // franchise-deck WhatsApp number.
    const email = container.querySelector('[data-testid="email-support-link"]');
    expect(email?.getAttribute("href")).toBe(
      `mailto:${APP.supportEmail}?subject=${encodeURIComponent("Order help — #BG-GRACE1")}`,
    );
    expect(email?.textContent).toContain("Email Support");
    await unmount();
  });

  it("falls back to the raw order id when the order carries no short code", async () => {
    const { container, unmount } = await mount(
      <CancellationGraceCard
        order={buildOrder({
          shortCode: "",
          deliveryStatus: "driver_allocated",
        })}
      />,
    );

    expect(
      container.querySelector('[data-testid="email-support-link"]')?.getAttribute("href"),
    ).toBe(`mailto:${APP.supportEmail}?subject=${encodeURIComponent("Order help — ord_grace_1")}`);
    await unmount();
  });

  it("does not depend on the placement timestamp to offer Cancel on a PLACED order", async () => {
    // Owner policy 2026-11-18 replaces the 60s placement-time window, so a
    // missing/unreadable placedAt no longer strips self-cancel on a PLACED
    // order; the server checks status + rider assignment, never placedAt.
    const { container, unmount } = await mount(
      <CancellationGraceCard order={buildOrder({ placedAt: undefined })} />,
    );

    expect(container.textContent).not.toContain("Cancellation Grace Period");
    expect(container.querySelector('[data-testid="cancel-order-button"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="grace-expired-card"]')).toBeNull();
    await unmount();
  });

  it("still offers self-cancel during PREPARING when no rider is assigned (owner policy 2026-11-18)", async () => {
    const { container, unmount } = await mount(
      <CancellationGraceCard
        order={buildOrder({
          status: { code: "PREPARING", label: "Preparing", kind: "in_progress", terminal: false },
        })}
      />,
    );

    expect(container.querySelector('[data-testid="cancel-order-button"]')).toBeTruthy();
    expect(container.textContent).toContain(
      "Kitchen is preparing your order — you can still cancel before a rider is assigned.",
    );
    expect(container.querySelector('[data-testid="call-store-link"]')).toBeNull();
    await unmount();
  });

  it("renders no cancellation UI once the order is terminal", async () => {
    const { container, unmount } = await mount(
      <CancellationGraceCard
        order={buildOrder({
          status: { code: "DELIVERED", label: "Delivered", kind: "completed", terminal: true },
        })}
      />,
    );

    expect(container.innerHTML).toBe("");
    await unmount();
  });

  it("never dials an unsafe staff-entered store phone", async () => {
    const { container, unmount } = await mount(
      <CancellationGraceCard
        order={buildOrder({
          store: { id: "s1", name: "Burgonomics CG Road", phone: "12345" },
          // Rider assigned closes self-cancel (owner policy 2026-11-18) so the
          // call-store card is the branch under test.
          riderPhone: "+919800000001",
        })}
      />,
    );

    expect(container.querySelector('[data-testid="call-store-link"]')).toBeNull();
    expect(container.textContent).toContain("Store phone unavailable");
    await unmount();
  });
});
