/** @vitest-environment jsdom */
/**
 * A11Y lane 2 (1) — order status changes must be announced on tracking.
 *
 * Pre-fix DeliveryStepTracker advances only colour/scale: no live region and
 * no aria-current, so a blind customer never hears the stage change. These
 * tests fail against the pre-fix source and pin:
 *  - exactly one polite, atomic live region (no double-speaking quantity/ETA),
 *  - silence on first mount (the page title already announces the screen),
 *  - the region text updates on stage change,
 *  - the active step exposes aria-current="step" (and only the active step).
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import { DeliveryStepTracker } from "./DeliveryStepTracker";
import type { PorterTrackingState } from "../hooks/usePorterLiveTracking";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;
let host: HTMLDivElement | null = null;

const mount = async (ui: React.ReactElement) => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(ui));
};

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  host = null;
  document.body.innerHTML = "";
});

const tracking = (over: Partial<PorterTrackingState>): PorterTrackingState => ({
  currentStage: 2,
  stageName: "Preparing your order",
  stageDescription: "The kitchen is preparing your burgers.",
  etaMinutes: 20,
  storeLocation: null,
  dropLocation: null,
  riderLocation: null,
  partnerName: "TestPartner",
  isDineIn: false,
  isTakeawayOrDineIn: false,
  isDelivered: false,
  isCancelled: false,
  isReconnecting: false,
  paymentState: "paid",
  awaitingCourier: false,
  ...over,
});

const liveRegions = () => Array.from(host!.querySelectorAll('[role="status"][aria-live="polite"]'));

describe("DeliveryStepTracker stage announcements (a11y)", () => {
  it("exposes exactly one polite, atomic live region", async () => {
    await mount(<DeliveryStepTracker tracking={tracking({})} />);
    const regions = liveRegions();
    expect(regions).toHaveLength(1);
    expect(regions[0].getAttribute("aria-atomic")).toBe("true");
  });

  it("stays silent on first mount so it cannot double-speak the page title", async () => {
    await mount(<DeliveryStepTracker tracking={tracking({})} />);
    expect(liveRegions()[0].textContent).toBe("");
  });

  it("announces the new stage name and description on stage change", async () => {
    await mount(<DeliveryStepTracker tracking={tracking({})} />);
    await act(async () => {
      root!.render(
        <DeliveryStepTracker
          tracking={tracking({
            currentStage: 3,
            stageName: "Out for Delivery",
            stageDescription: "Your courier is on the way with your feast.",
            riderName: "Test Rider",
          })}
        />,
      );
    });
    expect(liveRegions()).toHaveLength(1);
    expect(liveRegions()[0].textContent).toBe(
      "Out for Delivery. Your courier is on the way with your feast.",
    );
  });

  it("keeps the rider-cancel rebooking description instead of overwriting it at the ready stage", async () => {
    await mount(
      <DeliveryStepTracker
        tracking={tracking({
          currentStage: 3,
          stageName: "Courier cancelled - arranging another rider",
          stageDescription:
            "The assigned courier cancelled this delivery. We're arranging another rider for your order.",
          awaitingCourier: true,
          isRiderRebooking: true,
        })}
      />,
    );
    const text = host!.textContent ?? "";
    expect(text).toContain("Courier cancelled - arranging another rider");
    expect(text).toContain("We're arranging another rider for your order.");
    expect(text).not.toContain("Ready at outlet; courier not dispatched.");
  });

  it("shows packed-and-awaiting copy instead of out-for-delivery at the ready stage", async () => {
    await mount(
      <DeliveryStepTracker
        tracking={tracking({
          currentStage: 3,
          stageName: "Packed & awaiting courier",
          stageDescription: "Ready at outlet; courier not dispatched.",
          awaitingCourier: true,
        })}
      />,
    );

    const text = host!.textContent ?? "";
    expect(text).toContain("Packed & awaiting courier");
    expect(text).toContain("Ready at outlet; courier not dispatched.");
    expect(text).toContain("Awaiting courier");
    expect(text).not.toContain("Out for delivery");
    expect(text).not.toContain("On the Way");
  });

  it("marks only the active step with aria-current", async () => {
    await mount(
      <DeliveryStepTracker tracking={tracking({ currentStage: 2, paymentState: "paid" })} />,
    );
    const current = host!.querySelectorAll('[aria-current="step"]');
    expect(current).toHaveLength(1);
    expect(current[0].textContent).toContain("Grilling");
  });

  it("announces a cancellation instead of leaving the terminal state silent", async () => {
    await mount(<DeliveryStepTracker tracking={tracking({})} />);
    await act(async () => {
      root!.render(
        <DeliveryStepTracker
          tracking={tracking({
            currentStage: 1,
            isCancelled: true,
            stageName: "Order Cancelled",
            stageDescription: "Your refund is on its way.",
          })}
        />,
      );
    });
    expect(liveRegions()).toHaveLength(1);
    expect(liveRegions()[0].textContent).toBe("Order Cancelled. Your refund is on its way.");
  });
});

describe("DeliveryStepTracker fulfillment copy (W11-R1-F5)", () => {
  it("renders table-service labels for dine-in instead of counter pickup", async () => {
    await mount(
      <DeliveryStepTracker
        tracking={tracking({
          currentStage: 4,
          isDelivered: true,
          isDineIn: true,
          isTakeawayOrDineIn: true,
          tableNumber: "7",
          stageName: "Served at Table 7",
          stageDescription: "Your meal was served at your table.",
        })}
      />,
    );

    const text = host!.textContent ?? "";
    expect(text).toContain("Serving");
    expect(text).toContain("Table 7");
    expect(text).toContain("Served");
    expect(text).not.toContain("Collected");
    expect(text).not.toContain("At Counter");
  });

  it("keeps the counter labels for takeaway", async () => {
    await mount(
      <DeliveryStepTracker
        tracking={tracking({ currentStage: 3, isTakeawayOrDineIn: true, isDineIn: false })}
      />,
    );

    const text = host!.textContent ?? "";
    expect(text).toContain("Ready");
    expect(text).toContain("At Counter");
    expect(text).not.toContain("Table service");
  });

  it("uses semantic text-accent-text for ETA copy instead of text-accent", async () => {
    await mount(<DeliveryStepTracker tracking={tracking({ etaMinutes: 18 })} />);
    const etaSpan = Array.from(host!.querySelectorAll("span")).find(
      (s) => s.children.length === 0 && s.textContent === "18 mins",
    )?.parentElement;
    expect(etaSpan).toBeTruthy();
    const classes = etaSpan!.className.split(/\s+/);
    expect(classes).toContain("text-accent-text");
    expect(classes).not.toContain("text-accent");
  });
});
