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

async function mount(fulfillment: Fulfillment) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(
      <EstimatedDeliveryCountdown
        fulfillment={fulfillment}
        status={dispatched}
        estimatedMinutes={10}
      />,
    );
  });
  return host;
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
