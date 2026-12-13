/** @vitest-environment jsdom */
/**
 * Regression: completed orders parked at stage 3, a live rider pin shown
 * while the order was only packed awaiting a courier, impossible coordinates
 * accepted as real, and an ETA frozen at first render.
 */
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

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
  MapContainer: ({ children }: { children?: React.ReactNode }) => (
    <div className="leaflet-map-mock">{children}</div>
  ),
  TileLayer: () => null,
  Marker: () => null,
  Polyline: () => null,
  useMap: () => ({ setView: () => {}, fitBounds: () => {} }),
}));

import { LiveOrderMap } from "./LiveOrderMap";
import {
  getTrackingStateFromOrder,
  usePorterLiveTracking,
  type PorterTrackingState,
} from "../hooks/usePorterLiveTracking";
import { useStoreSelection } from "@/features/stores/state/storeStore";
import type { Order } from "@/features/orders";

const baseOrder = (overrides: Record<string, unknown>) =>
  ({
    id: "ord_reg",
    shortCode: "BG-REG1",
    fulfillment: "delivery",
    payment: { method: "online", label: "Paid Online", status: "paid" },
    store: { id: "s1", name: "Burgonomics CG Road", lat: 23.0131, lng: 72.5085 },
    address: { label: "Home", line1: "5 River Side", lat: 23.0338, lng: 72.5262 },
    items: [{ name: "Hero Burger", quantity: 1, unitPrice: 199 }],
    totals: { grandTotal: 199 },
    placedAt: new Date(Date.now() - 10_000).toISOString(),
    ...overrides,
  }) as unknown as Order;

beforeEach(() => {
  useStoreSelection.setState({ stores: [] });
});

afterEach(async () => {
  vi.useRealTimers();
  document.body.innerHTML = "";
});

describe("stage mapping: completion outranks in-progress substrings", () => {
  it("maps a completed-kind order with a stale OUT_FOR_DELIVERY code to stage 4", () => {
    const state = getTrackingStateFromOrder(
      baseOrder({
        status: { code: "OUT_FOR_DELIVERY", label: "Out", kind: "completed", terminal: true },
        delivery: { riderLocation: { lat: 23.02, lng: 72.515 } },
      }),
    );
    expect(state.currentStage).toBe(4);
    expect(state.isDelivered).toBe(true);
    expect(state.riderLocation).toBeNull();
  });

  it("maps DELIVERY_COMPLETED to stage 4, not stage 3", () => {
    const state = getTrackingStateFromOrder(
      baseOrder({ status: { code: "DELIVERY_COMPLETED", label: "Done", kind: "unknown" } }),
    );
    expect(state.currentStage).toBe(4);
    expect(state.isDelivered).toBe(true);
  });
});

describe("rider GPS honesty", () => {
  it("suppresses rider GPS while packed and awaiting a courier", () => {
    const state = getTrackingStateFromOrder(
      baseOrder({
        status: { code: "READY_FOR_PICKUP", label: "Ready", kind: "in_progress", terminal: false },
        delivery: { riderLocation: { lat: 23.02, lng: 72.515 } },
      }),
    );
    expect(state.currentStage).toBe(3);
    expect(state.awaitingCourier).toBe(true);
    expect(state.riderLocation).toBeNull();
  });

  it("renders no live pin on the map for an awaiting-courier state carrying GPS", () => {
    const state = getTrackingStateFromOrder(
      baseOrder({
        status: { code: "READY_FOR_PICKUP", label: "Ready", kind: "in_progress", terminal: false },
      }),
    );
    const html = renderToStaticMarkup(
      <LiveOrderMap tracking={{ ...state, riderLocation: { lat: 23.02, lng: 72.515 } }} />,
    );
    expect(html).not.toContain("rider-pin");
    expect(html).not.toContain("live tracking");
  });

  it("still renders the live pin for a genuinely in-transit order", () => {
    const state = getTrackingStateFromOrder(
      baseOrder({
        status: { code: "OUT_FOR_DELIVERY", label: "Out", kind: "in_progress", terminal: false },
      }),
    );
    const html = renderToStaticMarkup(
      <LiveOrderMap tracking={{ ...state, riderLocation: { lat: 23.02, lng: 72.515 } }} />,
    );
    expect(html).toContain("rider-pin");
    expect(html).toContain("live tracking");
  });
});

describe("coordinate sanity", () => {
  it("rejects out-of-range store coordinates instead of pinning them", () => {
    const state = getTrackingStateFromOrder(
      baseOrder({
        status: { code: "OUT_FOR_DELIVERY", label: "Out", kind: "in_progress", terminal: false },
        store: { id: "s1", name: "Burgonomics CG Road", lat: 999, lng: 72.5085 },
      }),
    );
    expect(state.storeLocation).toBeNull();
  });
});

describe("ETA freshness", () => {
  it("recomputes etaMinutes as time passes even when the order object is unchanged", async () => {
    const order = baseOrder({
      status: { code: "PREPARING", label: "Grilling", kind: "in_progress", terminal: false },
      estimatedAt: new Date(Date.now() + 120_000).toISOString(),
    });
    const seen: PorterTrackingState[] = [];
    function Probe() {
      seen.push(usePorterLiveTracking(order));
      return null;
    }
    vi.useFakeTimers();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(<Probe />));
    expect(seen.at(-1)?.etaMinutes).toBe(2);

    await act(async () => {
      vi.advanceTimersByTime(31_000);
    });
    expect(seen.at(-1)?.etaMinutes).toBe(1);

    await act(async () => root.unmount());
  });
});
