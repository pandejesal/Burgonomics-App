/** @vitest-environment jsdom */
/**
 * Legacy persisted orders can carry a FLAT-STRING `status` (`"DELIVERED"`,
 * `"CANCELLED"`, ...) instead of the typed `{ code, kind }` meta. The track
 * route seeds its cache from such a row before the server read lands, so the
 * tracker must normalize it like every sibling consumer does
 * (`resolveOrderStatus`) instead of falling back to stage 1 "Order placed".
 */
import { describe, expect, it } from "vitest";
import { getTrackingStateFromOrder } from "./usePorterLiveTracking";
import type { Order } from "@/features/orders";

const order = (overrides: Record<string, unknown> = {}) =>
  ({
    id: "ord_legacy_track",
    shortCode: "BG-LEGACY",
    fulfillment: "delivery",
    store: { id: "str_1", name: "Burgonomics Satellite" },
    items: [{ name: "Hero Burger", quantity: 1, unitPrice: 199 }],
    totals: { grandTotal: 199 },
    placedAt: new Date(Date.now() - 10_000).toISOString(),
    payment: { method: "online", status: "paid", label: "Paid" },
    ...overrides,
  }) as unknown as Order;

describe("legacy flat-string status normalization in getTrackingStateFromOrder", () => {
  it("renders a cached flat CANCELLED order as Order Cancelled", () => {
    const state = getTrackingStateFromOrder(order({ status: "CANCELLED" }));
    expect(state.isCancelled).toBe(true);
    expect(state.isDelivered).toBe(false);
    expect(state.stageName).toBe("Order Cancelled");
    expect(state.currentStage).toBe(1);
  });

  it("renders a cached flat DELIVERED order at the completed stage", () => {
    const state = getTrackingStateFromOrder(order({ status: "DELIVERED" }));
    expect(state.currentStage).toBe(4);
    expect(state.isDelivered).toBe(true);
    expect(state.isCancelled).toBe(false);
    expect(state.stageName).toBe("Delivered at Doorstep");
  });

  it("renders a cached flat DELIVERED takeaway order as collected", () => {
    const state = getTrackingStateFromOrder(
      order({ status: "DELIVERED", fulfillment: "takeaway" }),
    );
    expect(state.currentStage).toBe(4);
    expect(state.stageName).toBe("Collected at Counter");
  });

  it("renders a cached flat REFUNDED order as Order Refunded", () => {
    const state = getTrackingStateFromOrder(order({ status: "REFUNDED" }));
    expect(state.isCancelled).toBe(true);
    expect(state.isDelivered).toBe(false);
    expect(state.stageName).toBe("Order Refunded");
  });

  it("keeps a lowercase flat string working (legacy wire casing)", () => {
    expect(getTrackingStateFromOrder(order({ status: "cancelled" })).stageName).toBe(
      "Order Cancelled",
    );
  });

  it("renders a flat FAILED order as Order Failed", () => {
    expect(getTrackingStateFromOrder(order({ status: "FAILED" })).stageName).toBe("Order Failed");
  });

  it("still advances a flat OUT_FOR_DELIVERY order to the delivery stage", () => {
    const state = getTrackingStateFromOrder(order({ status: "OUT_FOR_DELIVERY" }));
    expect(state.currentStage).toBe(3);
    expect(state.stageName).toBe("Out for Delivery");
  });

  it("keeps object status meta behavior unchanged", () => {
    const delivered = getTrackingStateFromOrder(
      order({
        status: { code: "DELIVERED", label: "Delivered", kind: "completed", terminal: true },
      }),
    );
    expect(delivered.currentStage).toBe(4);
    const cancelled = getTrackingStateFromOrder(
      order({
        status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
      }),
    );
    expect(cancelled.stageName).toBe("Order Cancelled");
  });

  it("fills a missing kind on an object meta from the status catalog", () => {
    const state = getTrackingStateFromOrder(order({ status: { code: "DELIVERED" } }));
    expect(state.currentStage).toBe(4);
    expect(state.isDelivered).toBe(true);
  });

  it("handles a null order without throwing", () => {
    const state = getTrackingStateFromOrder(null);
    expect(state.currentStage).toBe(1);
    expect(state.isCancelled).toBe(false);
    expect(state.isDelivered).toBe(false);
  });

  it("keeps a genuine rider-cancel rebook state as arranging another rider, not cancelled", () => {
    const state = getTrackingStateFromOrder(
      order({
        status: {
          code: "RIDER_CANCELLED",
          label: "Rider cancelled - rebook required",
          kind: "in_progress",
          terminal: false,
        },
        needsRebook: true,
        deliveryStatus: "rider_cancelled",
      }),
    );
    expect(state.isCancelled).toBe(false);
    expect(state.isRiderRebooking).toBe(true);
    expect(state.currentStage).toBe(3);
    expect(state.stageName).toBe("Courier cancelled - arranging another rider");
  });

  it("shows the rebooked rider instead of choosing the stale RIDER_CANCELLED status", () => {
    const state = getTrackingStateFromOrder(
      order({
        status: {
          code: "RIDER_CANCELLED",
          label: "Rider cancelled - rebook required",
          kind: "in_progress",
          terminal: false,
        },
        needsRebook: false,
        deliveryStatus: "dispatched",
        riderName: "Replacement Rider",
        riderPhone: "+919800000001",
      }),
    );
    expect(state.isCancelled).toBe(false);
    expect(state.isRiderRebooking).toBeUndefined();
    expect(state.currentStage).toBe(3);
    expect(state.riderName).toBe("Replacement Rider");
    expect(state.stageName).not.toBe("Courier cancelled - arranging another rider");
  });

  it("does not render an inconsistent cancelled kind over a rider-cancel rebook", () => {
    const state = getTrackingStateFromOrder(
      order({
        status: {
          code: "RIDER_CANCELLED",
          label: "Cancelled",
          kind: "cancelled",
          terminal: false,
        },
        needsRebook: true,
        deliveryStatus: "rider_cancelled",
      }),
    );
    expect(state.isCancelled).toBe(false);
    expect(state.stageName).toBe("Courier cancelled - arranging another rider");
  });

  it("lets the server refunded payment truth win over the rider-cancel rebook copy", () => {
    const state = getTrackingStateFromOrder(
      order({
        status: {
          code: "RIDER_CANCELLED",
          label: "Rider cancelled - rebook required",
          kind: "in_progress",
          terminal: false,
        },
        needsRebook: true,
        deliveryStatus: "rider_cancelled",
        payment: { method: "online", status: "refunded", label: "Refunded" },
      }),
    );
    expect(state.isCancelled).toBe(true);
    expect(state.stageName).toBe("Order Cancelled");
    expect(state.stageDescription).toContain("refund");
  });
});
