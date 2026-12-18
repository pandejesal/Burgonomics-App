/** @vitest-environment jsdom */
/**
 * Review lane 5, finding 6 — the sandbox "Advance lifecycle" trigger is gated
 * INSIDE DeliveryStepTracker (`isDev()`), not only at the call site, so a
 * release bundle can never render it whatever prop a caller passes.
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const { isDevMock } = vi.hoisted(() => ({ isDevMock: vi.fn(() => true) }));
vi.mock("@/core/config", () => ({ isDev: () => isDevMock() }));

import { DeliveryStepTracker } from "./DeliveryStepTracker";
import type { PorterTrackingState } from "../hooks/usePorterLiveTracking";

let host: HTMLDivElement | null = null;
let root: Root | null = null;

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
  isDevMock.mockReset();
  isDevMock.mockReturnValue(true);
});

const tracking = (over: Partial<PorterTrackingState> = {}): PorterTrackingState => ({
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

const advanceButton = () =>
  Array.from(host!.querySelectorAll("button")).find((b) =>
    b.textContent?.includes("Advance stage"),
  ) ?? null;

describe("DeliveryStepTracker sandbox trigger DEV gate", () => {
  it("renders the sandbox trigger in a dev build when the handler is passed", async () => {
    await mount(<DeliveryStepTracker tracking={tracking()} onAdvanceDevStatus={() => {}} />);
    expect(advanceButton()).not.toBeNull();
  });

  it("renders no trigger without the handler, even in a dev build", async () => {
    await mount(<DeliveryStepTracker tracking={tracking()} />);
    expect(advanceButton()).toBeNull();
  });

  it("renders no trigger in a release build even when the handler is passed", async () => {
    isDevMock.mockReturnValue(false);
    await mount(<DeliveryStepTracker tracking={tracking()} onAdvanceDevStatus={() => {}} />);
    expect(advanceButton()).toBeNull();
  });
});
