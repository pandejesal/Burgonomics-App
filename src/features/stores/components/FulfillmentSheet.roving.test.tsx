/** @vitest-environment jsdom */
/**
 * Lane 4 (keyboard semantics) — FulfillmentSheet radiogroup.
 *
 * Pre-fix every fulfillment option is a Tab stop and Arrow keys do nothing,
 * while the group announces itself as a `radiogroup`. Fixed: a single tab
 * stop with APG arrow navigation over the existing local `selected` state.
 * Unsupported (natively disabled) options are skipped by arrows and stay out
 * of the tab order; End lands on the last ENABLED option.
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/core/services/haptics", () => ({
  HapticService: { selection: vi.fn(), impact: vi.fn(async () => {}) },
}));
vi.mock("@/core/services/audio", () => ({
  AudioService: { playClick: vi.fn(), playSuccess: vi.fn() },
}));
vi.mock("@/shared/components/common/BottomSheet", () => ({
  BottomSheet: ({ open, children }: { open: boolean; children?: React.ReactNode }) =>
    open ? <div data-testid="sheet">{children}</div> : null,
}));

import { FulfillmentSheet } from "./FulfillmentSheet";
import type { Fulfillment, Store } from "@/features/stores/models/Store";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;
let host: HTMLDivElement | null = null;

const store: Store = {
  id: "str_roving",
  name: "Vesu Outlet",
  address: "1 Main Road, Vesu",
  city: "Surat",
  area: "Vesu",
  lat: 21.15,
  lng: 72.77,
  phone: "+919876543210",
  imageUrl: null,
  hours: { open: "12:00 AM", close: "11:59 PM" },
  isOpen: true,
  isBusy: false,
  isRecentlyOpened: false,
  // Dine-in unsupported: the option renders natively disabled with an
  // "Unavailable" chip and must be skipped by arrows and Tab alike.
  supports: { delivery: true, takeaway: true, dineIn: false },
  etaMinutes: 25,
  pickupEtaMinutes: 15,
  pricing: {},
};

const onConfirm = vi.fn();

async function mount(value: Fulfillment | null) {
  onConfirm.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(
      <FulfillmentSheet
        open
        onOpenChange={() => {}}
        store={store}
        value={value}
        onConfirm={onConfirm}
      />,
    );
  });
  await act(async () => {});
}

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  host = null;
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

const radios = () => Array.from(host!.querySelectorAll<HTMLButtonElement>('button[role="radio"]'));

async function pressFocused(key: string) {
  const target = document.activeElement;
  if (!target) throw new Error("nothing is focused");
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
  await act(async () => {});
}

describe("FulfillmentSheet roving radiogroup", () => {
  it("exposes exactly one tab stop at the selected option and confirms nothing on mount", async () => {
    await mount("delivery");
    expect(radios().length).toBe(3);
    expect(radios().map((radio) => radio.tabIndex)).toEqual([0, -1, -1]);
    expect(radios()[2].disabled).toBe(true);
    expect(radios().map((radio) => radio.getAttribute("aria-checked"))).toEqual([
      "true",
      "false",
      "false",
    ]);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("ArrowDown selects the next enabled option and moves focus, without confirming", async () => {
    await mount("delivery");
    radios()[0].focus();
    await pressFocused("ArrowDown");
    expect(radios()[1].getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(radios()[1]);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("ArrowDown from takeaway wraps to delivery, skipping unsupported dine-in", async () => {
    await mount("takeaway");
    radios()[1].focus();
    await pressFocused("ArrowDown");
    expect(radios()[0].getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(radios()[0]);
  });

  it("Home/End land on the first/last ENABLED options, never the disabled one", async () => {
    await mount("delivery");
    radios()[0].focus();
    await pressFocused("End");
    expect(radios()[1].getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(radios()[1]);
    await pressFocused("Home");
    expect(radios()[0].getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(radios()[0]);
  });

  it("click still selects, and Continue confirms the arrow-chosen option", async () => {
    await mount("delivery");
    radios()[0].focus();
    await pressFocused("ArrowDown");
    const continueButton = Array.from(host!.querySelectorAll("button")).find((button) =>
      /continue/i.test(button.textContent ?? ""),
    );
    if (!continueButton) throw new Error("Continue button is not rendered");
    await act(async () => {
      continueButton.click();
    });
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onConfirm).toHaveBeenCalledWith("takeaway");
  });

  it("starts from the passed-in value with no selection change on mount", async () => {
    await mount("takeaway");
    expect(radios().map((radio) => radio.getAttribute("aria-checked"))).toEqual([
      "false",
      "true",
      "false",
    ]);
    expect(onConfirm).not.toHaveBeenCalled();
  });
});
