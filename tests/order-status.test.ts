import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it, expect } from "vitest";
import {
  advanceOrder,
  resolveStatus,
  nextStatusCode,
  buildTimeline,
  normalizeCodeForFulfillment,
  TIMELINE_RECIPES,
  type OrderState,
  type FulfillmentType,
} from "../src/features/orders/utils/orderStatusEngine";
import { getTrackingStateFromOrder } from "../src/features/tracking/hooks/usePorterLiveTracking";

describe("order-status pure logic", () => {
  const baseOrder = (fulfillment: FulfillmentType, placedAtIso: string): OrderState => ({
    id: "ord_test_001",
    fulfillment,
    status: resolveStatus("PLACED"),
    placedAt: placedAtIso,
  });

  it("advances delivery order through the expected recipe steps: PLACED -> PREPARING -> READY_FOR_PICKUP -> OUT_FOR_DELIVERY -> DELIVERED", () => {
    const placedAt = new Date("2026-08-17T12:00:00.000Z");
    const order = baseOrder("delivery", placedAt.toISOString());

    // At t + 10s (< 30s): no step advance
    const res1 = advanceOrder(order, new Date(placedAt.getTime() + 10_000));
    expect(res1.advanced).toBe(false);
    expect(res1.order.status.code).toBe("PLACED");

    // At t + 35s (step 1 = PREPARING)
    const res2 = advanceOrder(order, new Date(placedAt.getTime() + 35_000));
    expect(res2.advanced).toBe(true);
    expect(res2.order.status.code).toBe("PREPARING");
    expect(res2.order.status.terminal).toBe(false);
    expect(res2.timestamps["PREPARING"]).toBeDefined();

    // At t + 65s (step 2 = READY_FOR_PICKUP)
    const res3 = advanceOrder(res2.order, new Date(placedAt.getTime() + 65_000), res2.timestamps);
    expect(res3.advanced).toBe(true);
    expect(res3.order.status.code).toBe("READY_FOR_PICKUP");

    // At t + 95s (step 3 = OUT_FOR_DELIVERY)
    const res4 = advanceOrder(res3.order, new Date(placedAt.getTime() + 95_000), res3.timestamps);
    expect(res4.advanced).toBe(true);
    expect(res4.order.status.code).toBe("OUT_FOR_DELIVERY");

    // At t + 130s (step 4 = DELIVERED, terminal)
    const res5 = advanceOrder(res4.order, new Date(placedAt.getTime() + 130_000), res4.timestamps);
    expect(res5.advanced).toBe(true);
    expect(res5.order.status.code).toBe("DELIVERED");
    expect(res5.order.status.terminal).toBe(true);
    expect(res5.order.completedAt).toBeDefined();
  });

  it("shows RIDER_CANCELLED as an honest in-progress status, not unknown", () => {
    const meta = resolveStatus("RIDER_CANCELLED");
    expect(meta.kind).toBe("in_progress");
    expect(meta.terminal).toBe(false);
    expect(meta.label).toMatch(/courier cancelled/i);
    expect(meta.label).not.toBe("Update in progress");
  });

  it("tracks RIDER_CANCELLED as a live rebooking state, never terminal Order Cancelled", () => {
    const state = getTrackingStateFromOrder({
      id: "ord_rider_cancel_track",
      fulfillment: "delivery",
      paymentStatus: "completed",
      status: {
        code: "RIDER_CANCELLED",
        label: "Rider cancelled - rebook required",
        kind: "in_progress",
        terminal: false,
      },
      riderName: "Old Rider",
      riderPhone: "+91 90000 00000",
    } as any);
    expect(state.isCancelled).toBe(false);
    expect(state.isDelivered).toBe(false);
    expect(state.stageName).toMatch(/courier cancelled/i);
    expect(state.stageName).not.toContain("Order Cancelled");
    expect(state.awaitingCourier).toBe(true);
    expect(state.riderName).toBeUndefined();
  });

  it("advances takeaway order: PLACED -> PREPARING -> READY_FOR_PICKUP -> PICKED_UP", () => {
    const placedAt = new Date("2026-08-17T12:00:00.000Z");
    const order = baseOrder("takeaway", placedAt.toISOString());

    // Advance directly by 150s (jumping multiple steps to final)
    const res = advanceOrder(order, new Date(placedAt.getTime() + 150_000));
    expect(res.advanced).toBe(true);
    expect(res.order.status.code).toBe("PICKED_UP");
    expect(res.order.status.terminal).toBe(true);
    expect(res.timestamps["PREPARING"]).toBeDefined();
    expect(res.timestamps["READY_FOR_PICKUP"]).toBeDefined();
    expect(res.timestamps["PICKED_UP"]).toBeDefined();
  });

  it("advances dinein order: PLACED -> PREPARING -> READY_TO_SERVE -> COMPLETED", () => {
    const placedAt = new Date("2026-08-17T12:00:00.000Z");
    const order = baseOrder("dinein", placedAt.toISOString());

    // Advance to ready to serve (step 2 = 60s)
    const res = advanceOrder(order, new Date(placedAt.getTime() + 65_000));
    expect(res.advanced).toBe(true);
    expect(res.order.status.code).toBe("READY_TO_SERVE");
    expect(res.order.status.terminal).toBe(false);
  });

  it("does NOT advance already terminal orders (DELIVERED, CANCELLED, FAILED)", () => {
    const placedAt = new Date("2026-08-17T12:00:00.000Z");
    const order: OrderState = {
      id: "ord_cancelled",
      fulfillment: "delivery",
      status: resolveStatus("CANCELLED"),
      placedAt: placedAt.toISOString(),
    };

    const res = advanceOrder(order, new Date(placedAt.getTime() + 500_000));
    expect(res.advanced).toBe(false);
    expect(res.order.status.code).toBe("CANCELLED");
  });

  it("is fully deterministic based on injected now parameter", () => {
    const placedAt = new Date("2026-08-17T12:00:00.000Z");
    const order = baseOrder("delivery", placedAt.toISOString());

    const fixedClock = new Date("2026-08-17T12:01:05.000Z"); // 65s later

    const run1 = advanceOrder(order, fixedClock);
    const run2 = advanceOrder(order, fixedClock);

    expect(run1).toEqual(run2);
    expect(run1.order.status.code).toBe("READY_FOR_PICKUP");
  });

  it("buildTimeline constructs correct step states (completed, current, future)", () => {
    const timestamps = {
      PLACED: "2026-08-17T12:00:00.000Z",
      PREPARING: "2026-08-17T12:00:30.000Z",
    };

    const timeline = buildTimeline("delivery", "PREPARING", timestamps);

    expect(timeline).toHaveLength(5);
    expect(timeline[0].code).toBe("PLACED");
    expect(timeline[0].state).toBe("completed");
    expect(timeline[1].code).toBe("PREPARING");
    expect(timeline[1].state).toBe("current");
    expect(timeline[2].code).toBe("READY_FOR_PICKUP");
    expect(timeline[2].state).toBe("future");
  });

  describe("buildTimeline folds wire codes onto their recipe step (W29-R1)", () => {
    const currentCode = (fulfillment: FulfillmentType, code: string) =>
      buildTimeline(fulfillment, code, {}).find((step) => step.state === "current")?.code;

    it.each(["ORDER_PLACED", "ACCEPTED", "CONFIRMED", "confirmed"])(
      "%s lands on the first PLACED step as current",
      (code) => {
        const timeline = buildTimeline("delivery", code, {});
        expect(timeline[0]).toMatchObject({ code: "PLACED", state: "current" });
        expect(timeline.slice(1).every((step) => step.state === "future")).toBe(true);
      },
    );

    it.each(["KITCHEN_PREPARING", "PREPARING"])(
      "%s lands on the PREPARING step as current",
      (code) => {
        expect(currentCode("delivery", code)).toBe("PREPARING");
      },
    );

    it("dine-in DELIVERED lands on the last COMPLETED step as current", () => {
      const timeline = buildTimeline("dinein", "DELIVERED", {});
      expect(timeline.at(-1)).toMatchObject({ code: "COMPLETED", state: "current" });
      expect(timeline.slice(0, -1).every((step) => step.state === "completed")).toBe(true);
    });

    it("completed statuses land on their recipe's terminal step as current", () => {
      expect(buildTimeline("delivery", "DELIVERED", {}).at(-1)).toMatchObject({
        code: "DELIVERED",
        state: "current",
      });
      expect(buildTimeline("takeaway", "PICKED_UP", {}).at(-1)).toMatchObject({
        code: "PICKED_UP",
        state: "current",
      });
      expect(buildTimeline("dinein", "COMPLETED", {}).at(-1)).toMatchObject({
        code: "COMPLETED",
        state: "current",
      });
    });

    it("remaps terminal and ready codes across fulfillments onto the recipe step", () => {
      expect(normalizeCodeForFulfillment("dinein", "READY_FOR_PICKUP")).toBe("READY_TO_SERVE");
      expect(normalizeCodeForFulfillment("dinein", "PICKED_UP")).toBe("COMPLETED");
      expect(normalizeCodeForFulfillment("takeaway", "READY_TO_SERVE")).toBe("READY_FOR_PICKUP");
      expect(normalizeCodeForFulfillment("takeaway", "DELIVERED")).toBe("PICKED_UP");
      expect(normalizeCodeForFulfillment("delivery", "READY_TO_SERVE")).toBe("READY_FOR_PICKUP");
      expect(normalizeCodeForFulfillment("delivery", "COMPLETED")).toBe("DELIVERED");
      expect(currentCode("delivery", "COMPLETED")).toBe("DELIVERED");
      expect(currentCode("takeaway", "DELIVERED")).toBe("PICKED_UP");
    });

    it("RIDER_CANCELLED maps the delivery timeline to the current ready-for-courier step", () => {
      const timeline = buildTimeline("delivery", "RIDER_CANCELLED", {});
      expect(timeline.find((step) => step.state === "current")).toMatchObject({
        code: "READY_FOR_PICKUP",
      });
      expect(timeline[0].state).toBe("completed");
      expect(timeline.at(-1)?.state).toBe("future");
    });

    it("NO_RIDERS_FOUND maps the delivery timeline to the current ready-for-courier step", () => {
      const timeline = buildTimeline("delivery", "NO_RIDERS_FOUND", {});
      expect(timeline.find((step) => step.state === "current")).toMatchObject({
        code: "READY_FOR_PICKUP",
      });
      expect(timeline[0].state).toBe("completed");
      expect(timeline.at(-1)?.state).toBe("future");
    });

    it("leaves an unknown code unmatched so every step stays future", () => {
      const timeline = buildTimeline("delivery", "SOMETHING_NEW", {});
      expect(timeline.every((step) => step.state === "future")).toBe(true);
    });

    it("has exactly ONE buildTimeline definition across the orders status modules", () => {
      const countDefinitions = (relativePath: string) =>
        (
          readFileSync(resolve(process.cwd(), relativePath), "utf8").match(
            /function\s+buildTimeline\s*\(/g,
          ) ?? []
        ).length;
      expect(countDefinitions("src/features/orders/utils/orderStatusEngine.ts")).toBe(1);
      expect(countDefinitions("src/features/orders/services/ordersService.ts")).toBe(0);
    });
  });

  it("nextStatusCode returns the immediate next recipe code or null if terminal", () => {
    expect(nextStatusCode("delivery", "PLACED")).toBe("PREPARING");
    expect(nextStatusCode("delivery", "DELIVERED")).toBeNull();
    expect(nextStatusCode("takeaway", "READY_FOR_PICKUP")).toBe("PICKED_UP");
    expect(nextStatusCode("takeaway", "PICKED_UP")).toBeNull();
  });

  describe("aliases are folded before recipe lookup (W30-R1)", () => {
    const placedAt = new Date("2026-08-17T12:00:00.000Z");
    const orderWith = (code: string): OrderState => ({
      id: `ord_alias_${code}`,
      fulfillment: "delivery",
      status: resolveStatus(code),
      placedAt: placedAt.toISOString(),
    });

    it("KITCHEN_PREPARING does not regress to PLACED on an advance tick", () => {
      // 5s < one 30s step. The raw code missed the recipe (index -1), so the
      // target was step 0 and the in-progress order REGRESSED to PLACED.
      const res = advanceOrder(
        orderWith("KITCHEN_PREPARING"),
        new Date(placedAt.getTime() + 5_000),
      );
      expect(res.advanced).toBe(false);
      expect(res.order.status.code).toBe("KITCHEN_PREPARING");
    });

    it("CONFIRMED is read as the first recipe step, not as an unknown code", () => {
      const res = advanceOrder(orderWith("CONFIRMED"), new Date(placedAt.getTime() + 5_000));
      expect(res.advanced).toBe(false);
      expect(res.order.status.code).toBe("CONFIRMED");
    });

    it("nextStatusCode resolves aliases through the same map", () => {
      expect(nextStatusCode("delivery", "CONFIRMED")).toBe("PREPARING");
      expect(nextStatusCode("delivery", "KITCHEN_PREPARING")).toBe("READY_FOR_PICKUP");
      // Takeaway DELIVERED is the PICKED_UP recipe step (terminal) via the
      // fulfillment remap, never an unknown "no next step".
      expect(nextStatusCode("takeaway", "DELIVERED")).toBeNull();
    });
  });
});
