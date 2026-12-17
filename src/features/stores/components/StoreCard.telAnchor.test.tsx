/** @vitest-environment jsdom */
/**
 * "Call Store" used `window.open('tel:…', '_blank')`, which opens a blank
 * popup/tab on Android WebViews. The call action is now a real
 * <a href="tel:…"> anchor (the RiderContactCard pattern); an unsafe
 * staff-entered number still refuses to dial.
 */
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/core/services/haptics", () => ({
  HapticService: { impact: vi.fn(async () => {}) },
}));

import { StoreCard } from "@/features/stores/components/StoreCard";
import type { Store } from "@/features/stores/models/Store";

const makeStore = (phone: string | null): Store =>
  ({
    id: "store_tel",
    name: "Burgonomics Vesu",
    address: "1 Test Road",
    city: "Surat",
    area: "Vesu",
    lat: 21.15,
    lng: 72.77,
    phone,
    imageUrl: null,
    hours: { open: "11:00", close: "23:00" },
    isOpen: true,
    supports: { delivery: true, takeaway: true, dineIn: true },
    etaMinutes: 25,
    deliveryFee: 0,
    distanceKm: 1.2,
    acceptsOnline: true,
  }) as unknown as Store;

let container: HTMLDivElement | null = null;
let root: ReturnType<typeof createRoot> | null = null;

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  vi.restoreAllMocks();
});

async function mount(store: Store) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<StoreCard store={store} fulfillment="delivery" onSelect={() => {}} />);
  });
  // Open the detail sheet where the call action lives.
  const info = [...container.querySelectorAll("button")].find((b) =>
    (b.getAttribute("aria-label") ?? "").includes("View info and actions"),
  );
  await act(async () => {
    info?.click();
  });
  // BottomSheet portals outside the card container: search the document.
  return document.body as unknown as HTMLDivElement;
}

describe("StoreCard call action", () => {
  it("renders a tel: anchor and never window.open()s a tel: URL", async () => {
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    const el = await mount(makeStore("+919812345678"));

    const anchor = [...el.querySelectorAll("a")].find((a) =>
      (a.textContent ?? "").includes("Call Store"),
    );
    expect(anchor, "Call Store is an anchor").toBeTruthy();
    expect(anchor?.getAttribute("href")).toBe("tel:+919812345678");
    expect(openSpy.mock.calls.some((c) => String(c[0]).startsWith("tel:"))).toBe(false);
  });

  it("does not dial an unsafe staff-entered number", async () => {
    const el = await mount(makeStore("javascript:alert(1)"));

    const anchor = [...el.querySelectorAll("a")].find((a) =>
      (a.textContent ?? "").includes("Call Store"),
    );
    expect(anchor).toBeUndefined();
  });
});
