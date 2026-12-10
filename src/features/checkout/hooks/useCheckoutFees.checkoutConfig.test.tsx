/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CheckoutFeesContext } from "@/features/checkout/state/checkoutFeesTypes";

/**
 * The live-cart branch link now comes from checkout-config: the fee quote is
 * re-issued with the server branchId once the config answers, and the config
 * itself (branch, acceptsOnline, fee inputs) is exposed to the screen.
 */

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({
  quote: vi.fn(async (_ctx: CheckoutFeesContext) => {}),
  contexts: [] as CheckoutFeesContext[],
  getCheckoutConfig: vi.fn(),
}));

vi.mock("@/features/auth/state/authStore", () => ({
  useAuthStore: (select: (state: { user: unknown }) => unknown) =>
    select({ user: { id: "uid_1" } }),
  selectIsAuthenticated: () => true,
}));

vi.mock("@/features/checkout/services/checkoutQuote", () => ({
  quoteCheckoutFees: (ctx: CheckoutFeesContext) => {
    fixture.contexts.push(ctx);
    return fixture.quote(ctx);
  },
}));

vi.mock("@/features/stores/services/outletConfigService", () => ({
  outletConfigService: {
    getCheckoutConfig: fixture.getCheckoutConfig,
    getMenuScope: vi.fn(async () => ({
      success: false,
      error: { code: "STORE_NOT_LINKED", message: "not linked", retryable: false },
    })),
    resolveBranchId: vi.fn(async () => null),
    clearCache: vi.fn(),
  },
  STORE_NOT_LINKED_CODE: "STORE_NOT_LINKED",
}));

vi.mock("@/shared/hooks/useHydrated", () => ({ useHydrated: () => true }));

vi.mock("@/features/stores/state/storeStore", () => ({
  useStoreSelection: (select: (state: unknown) => unknown) =>
    select({ fulfillment: "takeaway", activeStore: { id: "store_cfg" } }),
}));

vi.mock("@/features/addresses", () => ({
  useAddressStore: (select: (state: unknown) => unknown) => select({ addresses: [] }),
  selectSelectedAddress: () => null,
}));

import { useCheckoutFees } from "@/features/checkout/hooks/useCheckoutFees";

let container: HTMLDivElement;
let root: Root;

function Probe() {
  const { checkoutConfig } = useCheckoutFees();
  return (
    <span data-testid="branch">
      {checkoutConfig
        ? `${checkoutConfig.branchId ?? "none"}:${String(checkoutConfig.acceptsOnline)}`
        : "pending"}
    </span>
  );
}

beforeEach(() => {
  fixture.contexts.length = 0;
  fixture.quote.mockClear();
  fixture.getCheckoutConfig.mockReset();
  fixture.getCheckoutConfig.mockResolvedValue({
    success: true,
    data: {
      branchId: "branch_cfg",
      acceptsOnline: true,
      pricing: null,
      deliveryFee: null,
      deliveryRadiusKm: null,
      etaMinutes: null,
      minPrepMinutes: null,
      pickupEtaMinutes: null,
      hours: null,
      supports: null,
      isOpen: true,
      status: "OPEN",
      storeStatusOverride: false,
    },
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe("useCheckoutFees checkout-config branch link", () => {
  it("re-quotes with the checkout-config branchId and exposes the config", async () => {
    await act(async () => root.render(<Probe />));

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="branch"]')?.textContent).toBe(
        "branch_cfg:true",
      );
    });
    await vi.waitFor(() => {
      expect(fixture.contexts.at(-1)?.branchId).toBe("branch_cfg");
    });
    expect(fixture.getCheckoutConfig).toHaveBeenCalledWith("store_cfg");
  });

  it("quotes branchless while config is delayed, then re-quotes with its branch", async () => {
    // The first quote goes out by storeId alone; a ready quote minted in
    // this window records branchId null, and order creation binds to THAT
    // (see branchIdForQuotedFees) — it never substitutes the late branch.
    let resolveConfig: (value: unknown) => void = () => {};
    fixture.getCheckoutConfig.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveConfig = resolve as (value: unknown) => void;
      }),
    );

    await act(async () => root.render(<Probe />));

    await vi.waitFor(() => {
      expect(fixture.contexts.length).toBeGreaterThanOrEqual(1);
    });
    expect(fixture.contexts[0]?.branchId).toBeNull();
    expect(container.querySelector('[data-testid="branch"]')?.textContent).toBe("pending");

    await act(async () => {
      resolveConfig({
        success: true,
        data: {
          branchId: "branch_cfg",
          acceptsOnline: true,
          pricing: null,
          deliveryFee: null,
          deliveryRadiusKm: null,
          etaMinutes: null,
          minPrepMinutes: null,
          pickupEtaMinutes: null,
          hours: null,
          supports: null,
          isOpen: true,
          status: "OPEN",
          storeStatusOverride: false,
        },
      });
    });

    await vi.waitFor(() => {
      expect(fixture.contexts.at(-1)?.branchId).toBe("branch_cfg");
    });
  });
});
