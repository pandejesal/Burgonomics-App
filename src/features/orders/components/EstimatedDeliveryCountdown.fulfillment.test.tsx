/** @vitest-environment jsdom */
/**
 * W12-R1-F1: the final stage is fulfillment-specific.
 *
 * The stage-4 label used to be `isDelivery ? "On The Way" : "Ready at Counter"`,
 * so a dine-in order (header: "Estimated Serving Time", "Being served at your
 * table") told the customer to collect at the counter. Delivery keeps its
 * courier wording, takeaway keeps the counter, and dine-in now says the food is
 * coming to the table.
 */
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { EstimatedDeliveryCountdown } from "./EstimatedDeliveryCountdown";
import type { OrderStatusMeta } from "../models";
import type { Fulfillment } from "@/features/stores/models/Store";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const dispatched = {
  code: "OUT_FOR_DELIVERY",
  label: "Dispatched",
  kind: "in_progress",
  terminal: false,
} as unknown as OrderStatusMeta;

let host: HTMLDivElement | null = null;
let root: ReturnType<typeof createRoot> | null = null;

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

async function mount(fulfillment: Fulfillment, status: OrderStatusMeta = dispatched) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(
      <EstimatedDeliveryCountdown
        fulfillment={fulfillment}
        status={status}
        estimatedMinutes={10}
      />,
    );
  });
  return host;
}

/** Index (0-based) of the stage node rendered as current, or -1. */
function currentStageIndex(el: HTMLElement): number {
  const stages = Array.from(el.querySelectorAll("div.z-10"));
  return stages.findIndex((stage) => stage.querySelector(".animate-pulse") !== null);
}

function statusMeta(overrides: Partial<OrderStatusMeta>): OrderStatusMeta {
  return {
    code: "PLACED",
    label: "Order placed",
    kind: "upcoming",
    terminal: false,
    ...overrides,
  } as OrderStatusMeta;
}

describe("EstimatedDeliveryCountdown stage-4 label follows fulfillment", () => {
  it("delivery: courier wording", async () => {
    const el = await mount("delivery");
    expect(el.textContent).toContain("Estimated Delivery");
    expect(el.textContent).toContain("On The Way");
    expect(el.textContent).not.toContain("Ready at Counter");
    expect(el.textContent).not.toContain("Ready to Serve");
  });

  it("takeaway: counter collection wording", async () => {
    const el = await mount("takeaway");
    expect(el.textContent).toContain("Estimated Pickup");
    expect(el.textContent).toContain("Ready at Counter");
    expect(el.textContent).not.toContain("On The Way");
    expect(el.textContent).not.toContain("Ready to Serve");
  });

  it("dine-in: table-service wording, never the counter", async () => {
    const el = await mount("dinein");
    expect(el.textContent).toContain("Estimated Serving Time");
    expect(el.textContent).toContain("Being served at your table");
    expect(el.textContent).toContain("Ready to Serve");
    expect(el.textContent).not.toContain("Ready at Counter");
    expect(el.textContent).not.toContain("On The Way");
  });
});

describe("EstimatedDeliveryCountdown stage index resolves exact codes first", () => {
  // W24-R1 F03: OUT_FOR_DELIVERY / READY_FOR_PICKUP are kind `in_progress`
  // too, and the old kind-first branch pinned them to the 3rd node ("On The
  // Grill") while the 4th node stayed future.
  it("OUT_FOR_DELIVERY (kind in_progress) marks the 4th node current", async () => {
    const el = await mount(
      "delivery",
      statusMeta({ code: "OUT_FOR_DELIVERY", label: "Out for delivery", kind: "in_progress" }),
    );
    expect(currentStageIndex(el)).toBe(3);
  });

  it("READY_FOR_PICKUP (kind in_progress) marks the 4th node current", async () => {
    const el = await mount(
      "takeaway",
      statusMeta({ code: "READY_FOR_PICKUP", label: "Ready for pickup", kind: "in_progress" }),
    );
    expect(currentStageIndex(el)).toBe(3);
  });

  it("PREPARING stays on the 3rd node", async () => {
    const el = await mount(
      "delivery",
      statusMeta({ code: "PREPARING", label: "Preparing", kind: "in_progress" }),
    );
    expect(currentStageIndex(el)).toBe(2);
  });

  it("an unknown status keeps the conservative first node", async () => {
    const el = await mount(
      "delivery",
      statusMeta({ code: "SOMETHING_NEW", label: "Update in progress", kind: "unknown" }),
    );
    expect(currentStageIndex(el)).toBe(0);
  });
});

describe("EstimatedDeliveryCountdown resolves legacy status aliases", () => {
  // W25-R1 F02: ACCEPTED / ORDER_PLACED were nodes 0 because only the exact
  // canonical codes were matched, even though the engine maps them to PLACED.
  it.each(["ACCEPTED", "ORDER_PLACED"])(
    "%s (kind upcoming) marks the 2nd node current",
    async (code) => {
      const el = await mount(
        "delivery",
        statusMeta({ code, label: "Order confirmed", kind: "upcoming" }),
      );
      expect(currentStageIndex(el)).toBe(1);
    },
  );

  it("CONFIRMED still marks the 2nd node current", async () => {
    const el = await mount(
      "delivery",
      statusMeta({ code: "CONFIRMED", label: "Order confirmed", kind: "upcoming" }),
    );
    expect(currentStageIndex(el)).toBe(1);
  });

  it("KITCHEN_PREPARING marks the 3rd node", async () => {
    const el = await mount(
      "delivery",
      statusMeta({ code: "KITCHEN_PREPARING", label: "Preparing", kind: "in_progress" }),
    );
    expect(currentStageIndex(el)).toBe(2);
  });
});

describe("EstimatedDeliveryCountdown terminal header is honest", () => {
  // W24-R1 F04: terminal includes CANCELLED/FAILED, but the header used to
  // render success green + "This order is complete" for every terminal state.
  it("a cancelled order never renders green completion", async () => {
    const el = await mount(
      "delivery",
      statusMeta({ code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true }),
    );
    const text = el.textContent ?? "";
    expect(text).toContain("This order was cancelled");
    expect(text).not.toContain("This order is complete");
    expect(el.querySelector(".text-success")).toBeNull();
  });

  it("a failed order reports it did not complete", async () => {
    const el = await mount(
      "delivery",
      statusMeta({ code: "FAILED", label: "Failed", kind: "failed", terminal: true }),
    );
    const text = el.textContent ?? "";
    expect(text).toContain("This order did not complete");
    expect(text).not.toContain("This order is complete");
    expect(el.querySelector(".text-success")).toBeNull();
  });

  it("a delivered order keeps the success completion copy", async () => {
    const el = await mount(
      "delivery",
      statusMeta({ code: "DELIVERED", label: "Delivered", kind: "completed", terminal: true }),
    );
    const text = el.textContent ?? "";
    expect(text).toContain("This order is complete");
    expect(el.querySelector(".text-success")).not.toBeNull();
  });
});
