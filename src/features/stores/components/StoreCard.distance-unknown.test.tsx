/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/core/services/haptics", () => ({
  HapticService: { impact: vi.fn(async () => {}) },
}));

import { StoreCard } from "@/features/stores/components/StoreCard";
import type { Store } from "@/features/stores/models/Store";

const makeStore = (distanceKm: number | undefined): Store => ({
  id: "store_dist",
  name: "Distance Kitchen",
  address: "1 Test Road",
  city: "Surat",
  area: "Vesu",
  lat: 21.15,
  lng: 72.77,
  phone: "+919000000000",
  imageUrl: null,
  hours: { open: "11:00", close: "23:00" },
  isOpen: true,
  isBusy: false,
  isRecentlyOpened: false,
  supports: { delivery: true, takeaway: true, dineIn: true },
  etaMinutes: 25,
  deliveryFee: 0,
  distanceKm,
  acceptsOnline: true,
});

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

const mainLabel = () =>
  container.querySelector('[aria-label^="Distance Kitchen"]')?.getAttribute("aria-label") ?? "";

describe("StoreCard distance honesty", () => {
  it.each([
    ["undefined", undefined],
    ["NaN", NaN],
    ["Infinity", Infinity],
    ["negative", -2],
  ] as const)("says distance unknown, never '— away', for %s distance", async (_label, km) => {
    await act(async () =>
      root.render(<StoreCard store={makeStore(km)} fulfillment="delivery" onSelect={() => {}} />),
    );

    expect(mainLabel()).toContain("Distance unknown.");
    expect(mainLabel()).not.toContain("— away");
    expect(container.textContent ?? "").not.toContain("— away");
    expect(container.textContent ?? "").not.toContain("NaN");
    expect(container.textContent ?? "").not.toContain("-2.0 km");
  });

  it("still announces a real distance", async () => {
    await act(async () =>
      root.render(<StoreCard store={makeStore(1.2)} fulfillment="delivery" onSelect={() => {}} />),
    );

    expect(mainLabel()).toContain("1.2 km away.");
    expect(container.textContent ?? "").toContain("1.2 km");
  });

  it("shows a genuine zero distance instead of dropping it", async () => {
    await act(async () =>
      root.render(<StoreCard store={makeStore(0)} fulfillment="delivery" onSelect={() => {}} />),
    );

    expect(mainLabel()).toContain("0 m away.");
    expect(container.textContent ?? "").toContain("0 m");
  });
});
