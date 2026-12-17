/**
 * A11Y-L2 (WCAG 4.1.2 Name, Role, Value) — /stores icon-only controls.
 *
 * Each StoreCard renders two 32px icon buttons: "info" (already labelled) and
 * a chevron that was `aria-hidden` with no name at all. The chevron is a real
 * control (it selects the store), so it must have a name that says what it
 * does and for which store.
 */
/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/core/services/haptics", () => ({
  HapticService: { impact: vi.fn(async () => {}) },
}));

import { StoreCard } from "@/features/stores/components/StoreCard";
import type { Store } from "@/features/stores/models/Store";

const makeStore = (name: string, id: string): Store => ({
  id,
  name,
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
  distanceKm: 1.2,
  acceptsOnline: true,
});

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe("A11Y-L2 — store card icon buttons have accessible names", () => {
  it("names every 32px icon-only button, including the store it acts on", async () => {
    const stores = Array.from({ length: 17 }, (_, i) =>
      makeStore(`Burgonomics ${i + 1}`, `store_${i + 1}`),
    );
    await act(async () =>
      root.render(
        <>
          {stores.map((store) => (
            <StoreCard key={store.id} store={store} fulfillment="delivery" onSelect={() => {}} />
          ))}
        </>,
      ),
    );

    const iconButtons = Array.from(container.querySelectorAll("button")).filter(
      (b) => b.classList.contains("h-8") && b.classList.contains("w-8"),
    );
    expect(iconButtons.length).toBe(17 * 2);

    const unnamed = iconButtons.filter(
      (b) => (b.getAttribute("aria-label") ?? b.textContent ?? "").trim().length === 0,
    );
    expect(unnamed).toHaveLength(0);

    // The select chevron names its store rather than being a bare arrow.
    for (const store of stores) {
      expect(
        container.querySelector(`button[aria-label="Select ${store.name}"]`),
        `missing select label for ${store.name}`,
      ).not.toBeNull();
    }
  });

  it("labels prep time as prep, never as a delivery promise", async () => {
    const store = {
      ...makeStore("Prep Only", "store_prep"),
      etaMinutes: null,
      prepEtaMinutes: 20,
    };
    await act(async () =>
      root.render(<StoreCard store={store} fulfillment="delivery" onSelect={() => {}} />),
    );

    const text = container.textContent ?? "";
    expect(text).not.toContain("Delivery in");
    expect(text).toContain("Prep 20 min");
    const accessibleLabel =
      container.querySelector('[aria-label^="Prep Only"]')?.getAttribute("aria-label") ?? "";
    expect(accessibleLabel).toContain("Prep time about 20 minutes");
    expect(accessibleLabel).not.toContain("Delivery in");
    expect(accessibleLabel).not.toContain("Delivery ETA");
  });

  it("only states a delivery ETA when the store carries a real one", async () => {
    const store = { ...makeStore("Real ETA", "store_eta"), etaMinutes: 35, prepEtaMinutes: 20 };
    await act(async () =>
      root.render(<StoreCard store={store} fulfillment="delivery" onSelect={() => {}} />),
    );

    const text = container.textContent ?? "";
    expect(text).toContain("Delivery ETA 35 min");
    expect(text).not.toContain("Delivery in");
  });

  it("states an outlet that does not accept online orders without hiding it", async () => {
    const linked = makeStore("Linked Kitchen", "store_linked");
    const unlinked = { ...makeStore("Unlinked Kitchen", "store_unlinked"), acceptsOnline: false };
    await act(async () =>
      root.render(
        <>
          <StoreCard store={linked} fulfillment="delivery" onSelect={() => {}} />
          <StoreCard store={unlinked} fulfillment="delivery" onSelect={() => {}} />
        </>,
      ),
    );

    // Both outlets are still listed/selectable; only the honest state differs.
    expect(container.textContent).toContain("Linked Kitchen");
    expect(container.textContent).toContain("Unlinked Kitchen");
    expect(container.textContent).toContain("Online ordering unavailable");
    expect(container.textContent?.match(/Online ordering unavailable/g)).toHaveLength(1);
  });

  it("gives the select control a visible keyboard focus ring", async () => {
    // F7: `focus:outline-none` used to remove the only focus indicator.
    await act(async () =>
      root.render(
        <StoreCard
          store={makeStore("Focus Ring", "store_focus")}
          fulfillment="delivery"
          onSelect={() => {}}
        />,
      ),
    );
    const select = container.querySelector<HTMLButtonElement>("button.flex-1");
    expect(select).not.toBeNull();
    expect(select!.className).toContain("focus-visible:ring-2");
    expect(select!.className).toContain("focus-visible:ring-primary");
  });
});
