/** @vitest-environment jsdom */
/**
 * Regression: the post-order "Open in Google Maps" link used to be a bare
 * `target="_blank"` anchor that loaded Google Maps web inside the Android
 * popup WebView. Clicks now go through the native-aware opener while keeping
 * a clean, accessible `href` and `rel="noopener noreferrer"`.
 */
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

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
  type PorterTrackingState,
} from "../hooks/usePorterLiveTracking";
import type { Order } from "@/features/orders";

const storeCoords = { lat: 23.0131, lng: 72.5085 };
const dropCoords = { lat: 23.0338, lng: 72.5262 };

function makeOrder(overrides: Record<string, unknown> = {}) {
  return {
    id: "ord_maps_handoff",
    shortCode: "BG-MAP1",
    fulfillment: "delivery",
    payment: { method: "online", label: "Paid Online", status: "paid" },
    status: { code: "OUT_FOR_DELIVERY", label: "On the way", kind: "in_progress", terminal: false },
    store: { id: "s1", name: "Burgonomics CG Road", ...storeCoords },
    address: { label: "Home", line1: "5 River Side", ...dropCoords },
    items: [{ name: "Hero Burger", quantity: 1, unitPrice: 199 }],
    totals: { grandTotal: 199 },
    placedAt: new Date(Date.now() - 10_000).toISOString(),
    ...overrides,
  } as unknown as Order;
}

function stubCapacitorWindow(native: boolean) {
  const originalWindow = window;
  const openMock = vi.fn();
  const assignMock = vi.fn();
  const fakeLocation = { ...originalWindow.location, assign: assignMock };
  const cap = {
    isNativePlatform: () => native,
    getPlatform: () => (native ? "android" : "web"),
  };

  const proxy = new Proxy(originalWindow, {
    get(target, prop) {
      if (prop === "Capacitor") return cap;
      if (prop === "location") return fakeLocation;
      if (prop === "open") return openMock;
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  vi.stubGlobal("window", proxy);
  return { openMock, assignMock };
}

function renderAndClickDirections(trackingOverrides?: PorterTrackingState) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  act(() => {
    root.render(<LiveOrderMap tracking={trackingOverrides ?? trackingDefault()} />);
  });

  const anchor = Array.from(container.querySelectorAll("a")).find((a) =>
    a.textContent?.includes("Open in Google Maps"),
  );
  if (!anchor) throw new Error("Directions anchor not rendered");

  let dispatchResult = true;
  act(() => {
    dispatchResult = anchor.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
    );
  });

  return {
    anchor,
    dispatchResult,
    cleanup: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

function trackingDefault() {
  return getTrackingStateFromOrder(makeOrder());
}

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("LiveOrderMap — Open in Google Maps link", () => {
  it("keeps a clean Google Maps href with rel=noopener noreferrer", () => {
    const { openMock } = stubCapacitorWindow(false);
    const view = renderAndClickDirections();

    try {
      const expectedUrl = `https://www.google.com/maps/dir/?api=1&origin=${storeCoords.lat},${storeCoords.lng}&destination=${dropCoords.lat},${dropCoords.lng}`;
      expect(view.anchor.getAttribute("href")).toBe(expectedUrl);
      expect(view.anchor.getAttribute("target")).toBe("_blank");
      expect(view.anchor.getAttribute("rel")).toBe("noopener noreferrer");
      // Click was intercepted (default prevented), so openMock saw exactly one open.
      expect(view.dispatchResult).toBe(false);
      expect(openMock).toHaveBeenCalledTimes(1);
      expect(openMock).toHaveBeenCalledWith(expectedUrl, "_blank", "noopener,noreferrer");
    } finally {
      view.cleanup();
    }
  });

  it("hands off to native bridge location.assign (not a blank popup) on native Android click", () => {
    const { openMock, assignMock } = stubCapacitorWindow(true);
    const view = renderAndClickDirections();

    try {
      expect(view.dispatchResult).toBe(false);
      expect(assignMock).toHaveBeenCalledTimes(1);
      expect(assignMock).toHaveBeenCalledWith(view.anchor.getAttribute("href"));
      expect(assignMock.mock.calls[0]?.[0]).toContain("destination=23.0338,72.5262");
      expect(openMock).not.toHaveBeenCalled();
    } finally {
      view.cleanup();
    }
  });

  it("uses a destination-only Maps URL for takeaway / dine-in and hands it off natively", () => {
    const { assignMock } = stubCapacitorWindow(true);
    const state = getTrackingStateFromOrder(makeOrder({ fulfillment: "takeaway" }));
    const view = renderAndClickDirections({ ...state, isTakeawayOrDineIn: true });

    try {
      expect(view.anchor.getAttribute("href")).toBe(
        `https://www.google.com/maps/dir/?api=1&destination=${dropCoords.lat},${dropCoords.lng}`,
      );
      expect(assignMock).toHaveBeenCalledWith(view.anchor.getAttribute("href"));
    } finally {
      view.cleanup();
    }
  });
});
