/** @vitest-environment jsdom */
/**
 * The cancelled tracking stage must describe the store-return of a counter-UPI
 * tender, not an in-app/gateway refund. Online and cash orders keep their
 * existing wording byte-for-byte.
 */
import { describe, expect, it } from "vitest";
import { getTrackingStateFromOrder } from "./usePorterLiveTracking";
import {
  COUNTER_UPI_CANCEL_PENDING_COPY,
  COUNTER_UPI_RETURN_COMPLETED_COPY,
} from "@/features/orders/utils/refundCopy";
import type { Order } from "@/features/orders";

const cancelledOrder = (overrides: Record<string, unknown> = {}) =>
  ({
    id: "ord_counter_track",
    shortCode: "BG-COUNTER1",
    status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
    fulfillment: "takeaway",
    store: { id: "str_1", name: "Burgonomics Satellite" },
    items: [{ name: "Hero Burger", quantity: 1, unitPrice: 199 }],
    totals: { grandTotal: 199 },
    placedAt: new Date(Date.now() - 10_000).toISOString(),
    ...overrides,
  }) as unknown as Order;

const counterUpiStamp = {
  payment: { method: "upi", label: "Paid at counter", status: "completed" },
  receiptEvidence: {
    kind: "counter_upi",
    paise: 19900,
    stampedAtMs: 1763800000000,
    by: "server",
  },
  counterUpiCollectedPaise: 19900,
};

describe("cancelled tracking copy for counter UPI", () => {
  const pending = cancelledOrder({
    ...counterUpiStamp,
    payment: { ...counterUpiStamp.payment, refundStatus: "PENDING_APPROVAL" },
  });

  it("names the store counter return while the review is pending", () => {
    const state = getTrackingStateFromOrder(pending);
    expect(state.stageDescription).toBe(COUNTER_UPI_CANCEL_PENDING_COPY);
    expect(state.stageDescription).toContain("returned at the counter once the store confirms");
    expect(state.stageDescription).not.toMatch(
      /refund has been initiated|refund to the original method|bank|card|upi app|₹|\d/i,
    );
  });

  it("names the completed counter return on a server refund stamp", () => {
    for (const order of [
      cancelledOrder({
        ...counterUpiStamp,
        payment: { ...counterUpiStamp.payment, refundStatus: "REFUNDED" },
      }),
      cancelledOrder({ ...counterUpiStamp, refundStatus: "COMPLETED" }),
    ]) {
      expect(getTrackingStateFromOrder(order).stageDescription).toBe(
        COUNTER_UPI_RETURN_COMPLETED_COPY,
      );
    }
  });

  it("keeps the online refund-initiated copy byte-for-byte", () => {
    const online = cancelledOrder({ payment: { method: "online", status: "refunded" } });
    expect(getTrackingStateFromOrder(online).stageDescription).toBe(
      "This order was cancelled. Your refund has been initiated.",
    );
  });

  it("keeps the generic copy for online, cash and unstamped orders", () => {
    for (const order of [
      cancelledOrder({ payment: { method: "online", status: "paid" } }),
      cancelledOrder({ payment: { method: "cod", status: "paid" }, paymentChannel: "cash" }),
      cancelledOrder({ payment: { method: "upi", status: "completed" } }),
    ]) {
      expect(getTrackingStateFromOrder(order).stageDescription).toBe("This order was cancelled.");
    }
  });
});
