/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/core/services/haptics", () => ({
  HapticService: { impact: vi.fn(async () => {}), selection: vi.fn() },
}));
vi.mock("@/shared/components/common/BottomSheet", () => ({
  BottomSheet: ({
    open,
    title,
    description,
    children,
  }: {
    open: boolean;
    title?: string;
    description?: string;
    children?: React.ReactNode;
  }) =>
    open ? (
      <div data-testid="sheet">
        <h2>{title}</h2>
        <p>{description}</p>
        {children}
      </div>
    ) : null,
}));

import { NearestStoreSheet } from "./NearestStoreSheet";
import { FulfillmentSheet } from "./FulfillmentSheet";
import { KitchenClosedBanner } from "@/shared/components/feedback/KitchenClosedBanner";
import { useStoreSelection } from "@/features/stores/state/storeStore";
import type { Store } from "@/features/stores/models/Store";

const makeStore = (overrides: Partial<Store> = {}): Store => ({
  id: "str_001",
  name: "Burgonomics Navrangpura",
  address: "HL Road, Navrangpura, Ahmedabad",
  city: "Ahmedabad",
  area: "Navrangpura",
  lat: 23.037,
  lng: 72.561,
  phone: "+919000000000",
  imageUrl: null,
  hours: { open: "11:00", close: "23:00" },
  isOpen: true,
  isBusy: false,
  isRecentlyOpened: false,
  supports: { delivery: true, takeaway: true, dineIn: true },
  etaMinutes: 25,
  deliveryRadiusKm: 7,
  acceptsOnline: true,
  ...overrides,
});

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers();
  // 08:00 AM IST = 02:30 UTC (before 11:00 AM IST open)
  vi.setSystemTime(new Date("2027-01-02T02:30:00.000Z"));
  useStoreSelection.setState({ activeStore: null, fulfillment: "delivery" });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  useStoreSelection.setState({ activeStore: null, fulfillment: "delivery" });
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("Closed store browsing flow", () => {
  it("NearestStoreSheet allows selecting a closed store to browse the menu", async () => {
    const onConfirm = vi.fn();
    const closedStore = makeStore();

    await act(async () => {
      root.render(
        <NearestStoreSheet
          open
          onOpenChange={() => {}}
          store={closedStore}
          onConfirm={onConfirm}
          onChoose={() => {}}
          fulfillment="delivery"
        />,
      );
    });

    const browseButton = Array.from(container.querySelectorAll("button")).find((b) =>
      (b.textContent ?? "").includes("Browse menu (Burgonomics Navrangpura)"),
    );
    expect(browseButton).toBeDefined();
    expect(browseButton!.disabled).toBe(false);

    await act(async () => browseButton!.click());
    expect(onConfirm).toHaveBeenCalledWith(closedStore);
  });

  it("NearestStoreSheet keeps unavailable and out-of-area stores blocked", async () => {
    const onConfirm = vi.fn();
    await act(async () => {
      root.render(
        <NearestStoreSheet
          open
          onOpenChange={() => {}}
          store={makeStore({ acceptsOnline: false })}
          onConfirm={onConfirm}
          onChoose={() => {}}
          fulfillment="delivery"
        />,
      );
    });

    const blockedBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      (b.textContent ?? "").includes("Not taking online orders"),
    );
    expect(blockedBtn).toBeDefined();
    expect(blockedBtn!.disabled).toBe(true);
    await act(async () => blockedBtn!.click());
    expect(onConfirm).not.toHaveBeenCalled();

    await act(async () => {
      root.render(
        <NearestStoreSheet
          open
          onOpenChange={() => {}}
          store={makeStore({ acceptsOnline: true })}
          onConfirm={onConfirm}
          onChoose={() => {}}
          fulfillment="delivery"
          userCoords={{ lat: 23.5, lng: 73.0 }}
        />,
      );
    });

    // StoreCard's main row conveys the block via aria-disabled (it stays
    // focusable so a tap can explain why), while the footer CTA is disabled.
    const farBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      (b.textContent ?? "").includes("Outside delivery area"),
    );
    expect(farBtn).toBeDefined();
    expect(farBtn!.getAttribute("aria-disabled")).toBe("true");
    await act(async () => farBtn!.click());
    expect(onConfirm).not.toHaveBeenCalled();
    const farCta = Array.from(container.querySelectorAll("button")).find(
      (b) => (b.textContent ?? "").trim() === "Outside delivery area",
    );
    expect(farCta).toBeDefined();
    expect(farCta!.disabled).toBe(true);

    // Stores without configured hours stay blocked (legacy outlets must not
    // become orderable just because they are missing a schedule).
    await act(async () => {
      root.render(
        <NearestStoreSheet
          open
          onOpenChange={() => {}}
          store={makeStore({ hours: null })}
          onConfirm={onConfirm}
          onChoose={() => {}}
          fulfillment="delivery"
        />,
      );
    });
    const noHoursCta = Array.from(container.querySelectorAll("button")).find(
      (b) => (b.textContent ?? "").trim() === "Hours unavailable",
    );
    expect(noHoursCta).toBeDefined();
    expect(noHoursCta!.disabled).toBe(true);
    await act(async () => noHoursCta!.click());
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("KitchenClosedBanner renders closed copy for closed and unconfigured active stores", async () => {
    useStoreSelection.setState({ activeStore: makeStore() });
    await act(async () => {
      root.render(<KitchenClosedBanner />);
    });
    expect(container.textContent).toContain("We are currently closed. Kitchen opens at 11:00 AM.");
    expect(container.textContent).toContain("You can browse the full menu now");

    useStoreSelection.setState({ activeStore: makeStore({ hours: null }) });
    await act(async () => {
      root.render(<KitchenClosedBanner />);
    });
    expect(container.textContent).toContain("Outlet hours are not configured yet.");
  });

  it("FulfillmentSheet permits inspecting/selecting fulfillment while closed with a warning note", async () => {
    const onConfirm = vi.fn();
    await act(async () => {
      root.render(
        <FulfillmentSheet
          open
          onOpenChange={() => {}}
          store={makeStore()}
          value="delivery"
          onConfirm={onConfirm}
        />,
      );
    });

    expect(container.textContent).toContain("Burgonomics Navrangpura is closed right now.");
    const takeaway = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[role="radio"]'),
    )[1];
    expect(takeaway.disabled).toBe(false);
    await act(async () => takeaway.click());
    const continueBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      /continue/i.test(b.textContent ?? ""),
    );
    expect(continueBtn?.disabled).toBe(false);
    await act(async () => continueBtn?.click());
    expect(onConfirm).toHaveBeenCalledWith("takeaway");
  });
});
