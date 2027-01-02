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

const outlet = vi.hoisted(() => ({
  getCheckoutConfig: vi.fn(),
}));
vi.mock("@/features/stores/services/outletConfigService", () => ({
  STORE_NOT_LINKED_CODE: "STORE_NOT_LINKED",
  outletConfigService: {
    getCheckoutConfig: outlet.getCheckoutConfig,
    getMenuScope: vi.fn(async () => ({
      success: false,
      error: { code: "STORE_NOT_LINKED", message: "not linked", retryable: false },
    })),
    resolveBranchId: vi.fn(async () => null),
    clearCache: vi.fn(),
  },
}));

import { StoreCard } from "@/features/stores/components/StoreCard";
import type { Store } from "@/features/stores/models/Store";

/**
 * The card's unavailable state comes from checkout-config's `acceptsOnline`,
 * resolved per store — never guessed from an outlet id. A transient failure
 * leaves the state unknown (no badge), a STORE_NOT_LINKED answer is shown.
 */

const makeStore = (id: string): Store => ({
  id,
  name: "Fetched Kitchen",
  address: "1 Test Road",
  city: "Surat",
  area: "Vesu",
  lat: 21.15,
  lng: 72.77,
  phone: "",
  imageUrl: null,
  hours: { open: "11:00", close: "23:00" },
  isOpen: true,
  isBusy: false,
  isRecentlyOpened: false,
  supports: { delivery: true, takeaway: true, dineIn: true },
  etaMinutes: null,
  acceptsOnline: undefined,
});

const configResult = (acceptsOnline: boolean) => ({
  success: true as const,
  data: { branchId: "branch_x", acceptsOnline },
});

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.clearAllMocks();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe("StoreCard unavailable state from checkout-config", () => {
  it("shows unavailable when the fetched acceptsOnline is false and blocks selection", async () => {
    outlet.getCheckoutConfig.mockResolvedValue(configResult(false));
    const onSelect = vi.fn();

    await act(async () => {
      root.render(
        <StoreCard
          store={makeStore("store_fetch_false")}
          fulfillment="delivery"
          onSelect={onSelect}
        />,
      );
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Online ordering unavailable");
    });
    expect(outlet.getCheckoutConfig).toHaveBeenCalledWith("store_fetch_false");

    const rowButton = container.querySelector<HTMLButtonElement>("button.flex-1");
    expect(rowButton?.getAttribute("aria-disabled")).toBe("true");
    await act(async () => rowButton?.click());
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("shows unavailable on STORE_NOT_LINKED from checkout-config and blocks selection", async () => {
    outlet.getCheckoutConfig.mockResolvedValue({
      success: false,
      error: { code: "STORE_NOT_LINKED", message: "not linked", retryable: false },
    });
    const onSelect = vi.fn();

    await act(async () => {
      root.render(
        <StoreCard
          store={makeStore("store_fetch_unlinked")}
          fulfillment="delivery"
          onSelect={onSelect}
        />,
      );
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Online ordering unavailable");
    });

    const rowButton = container.querySelector<HTMLButtonElement>("button.flex-1");
    expect(rowButton?.getAttribute("aria-disabled")).toBe("true");
    await act(async () => rowButton?.click());
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("keeps out-of-area delivery stores non-selectable even when open", async () => {
    const onSelect = vi.fn();
    const store = { ...makeStore("store_far"), acceptsOnline: true };
    await act(async () => {
      root.render(<StoreCard store={store} fulfillment="delivery" outOfArea onSelect={onSelect} />);
    });

    const rowButton = container.querySelector<HTMLButtonElement>("button.flex-1");
    expect(rowButton?.getAttribute("aria-disabled")).toBe("true");
    await act(async () => rowButton?.click());
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("allows selecting a closed store with configured hours but blocks hours-unavailable stores", async () => {
    vi.useFakeTimers();
    // 08:00 AM IST = 02:30 UTC (before 11:00 AM IST open)
    vi.setSystemTime(new Date("2027-01-02T02:30:00.000Z"));
    try {
      const onSelectClosed = vi.fn();
      const closedStore: Store = {
        ...makeStore("str_001"),
        name: "Burgonomics HL Road",
        hours: { open: "11:00", close: "23:00" },
        acceptsOnline: true,
      };
      await act(async () => {
        root.render(
          <StoreCard store={closedStore} fulfillment="delivery" onSelect={onSelectClosed} />,
        );
      });

      expect(container.textContent).toContain("Closed");
      const closedBtn = container.querySelector<HTMLButtonElement>("button.flex-1");
      expect(closedBtn?.getAttribute("aria-disabled")).toBe("false");
      await act(async () => closedBtn?.click());
      expect(onSelectClosed).toHaveBeenCalledWith(closedStore);

      const onSelectNoHours = vi.fn();
      const noHoursStore: Store = {
        ...makeStore("str_002"),
        name: "Burgonomics Unconfigured",
        hours: null,
        acceptsOnline: true,
      };
      await act(async () => {
        root.render(
          <StoreCard store={noHoursStore} fulfillment="delivery" onSelect={onSelectNoHours} />,
        );
      });

      expect(container.textContent).toContain("Hours unavailable");
      const noHoursBtn = container.querySelector<HTMLButtonElement>("button.flex-1");
      expect(noHoursBtn?.getAttribute("aria-disabled")).toBe("true");
      await act(async () => noHoursBtn?.click());
      expect(onSelectNoHours).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("guesses nothing on a transient failure: no badge, store still listed", async () => {
    outlet.getCheckoutConfig.mockResolvedValue({
      success: false,
      error: { code: "OUTLET_CONFIG_UNAVAILABLE", message: "down", retryable: true },
    });

    await act(async () => {
      root.render(<StoreCard store={makeStore("store_fetch_down")} fulfillment="delivery" />);
    });
    // Let the config promise settle, then assert the unknown state honestly.
    await vi.waitFor(() => {
      expect(outlet.getCheckoutConfig).toHaveBeenCalledWith("store_fetch_down");
    });
    await act(async () => {});

    expect(container.textContent).toContain("Fetched Kitchen");
    expect(container.textContent).not.toContain("Online ordering unavailable");
  });
});
