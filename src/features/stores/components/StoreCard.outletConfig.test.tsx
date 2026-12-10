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
  it("shows unavailable when the fetched acceptsOnline is false", async () => {
    outlet.getCheckoutConfig.mockResolvedValue(configResult(false));

    await act(async () => {
      root.render(<StoreCard store={makeStore("store_fetch_false")} fulfillment="delivery" />);
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Online ordering unavailable");
    });
    expect(outlet.getCheckoutConfig).toHaveBeenCalledWith("store_fetch_false");
  });

  it("shows unavailable on STORE_NOT_LINKED from checkout-config", async () => {
    outlet.getCheckoutConfig.mockResolvedValue({
      success: false,
      error: { code: "STORE_NOT_LINKED", message: "not linked", retryable: false },
    });

    await act(async () => {
      root.render(<StoreCard store={makeStore("store_fetch_unlinked")} fulfillment="delivery" />);
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Online ordering unavailable");
    });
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
