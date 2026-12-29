/** @vitest-environment jsdom */
/**
 * Render-window guard: switching the selected delivery address must turn
 * `useCheckoutFees().view.payEnabled` false IMMEDIATELY on the re-render —
 * before any new quote resolves and while the old ready quote is still in
 * `checkoutFees` (its fare + deliveryQuoteId belong to the previous drop).
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const fixture = vi.hoisted(() => ({
  selectedId: "addr_a",
  addresses: [
    { id: "addr_a", lat: 19.076, lng: 72.8777, isDefault: true },
    { id: "addr_b", lat: 19.095, lng: 72.89, isDefault: false },
  ],
}));

vi.mock("@/features/auth/state/authStore", () => ({
  useAuthStore: (select: (s: unknown) => unknown) => select({ isAuthenticated: true }),
  selectIsAuthenticated: (s: { isAuthenticated: boolean }) => s.isAuthenticated,
}));

vi.mock("@/shared/hooks/useHydrated", () => ({ useHydrated: () => true }));

vi.mock("@/features/stores/state/storeStore", () => ({
  useStoreSelection: (select: (s: unknown) => unknown) =>
    select({ fulfillment: "delivery", activeStore: { id: "store_a" } }),
}));

vi.mock("@/features/cart/state/cartStore", () => ({
  useCartStore: (select: (s: unknown) => unknown) => select({ lines: [] }),
}));

vi.mock("@/features/addresses", () => ({
  useAddressStore: (select: (s: unknown) => unknown) =>
    select({ addresses: fixture.addresses, selectedId: fixture.selectedId }),
  selectSelectedAddress: (s: { addresses: Array<{ id: string }>; selectedId: string | null }) =>
    s.addresses.find((a) => a.id === s.selectedId) ?? null,
}));

vi.mock("@/features/stores/services/outletConfigService", () => ({
  outletConfigService: { getCheckoutConfig: vi.fn(async () => ({ success: false })) },
}));

// The new quote NEVER lands during this test: checkoutFees stays the old
// ready quote for drop pin A, mimicking the pre-response window (and even a
// stalled request that never calls beginFeesRequest).
vi.mock("@/features/checkout/services/checkoutQuote", () => ({
  quoteCheckoutFees: vi.fn(() => new Promise(() => {})),
}));

import { useCheckoutStore } from "@/features/checkout/state/checkoutStore";
import { useCheckoutFees, type UseCheckoutFeesResult } from "./useCheckoutFees";

let latest: UseCheckoutFeesResult | null = null;
let root: Root | null = null;

function Probe({ onResult }: { onResult: (r: UseCheckoutFeesResult) => void }) {
  const result = useCheckoutFees();
  React.useEffect(() => {
    onResult(result);
  });
  return null;
}

beforeEach(() => {
  fixture.selectedId = "addr_a";
  useCheckoutStore.getState().reset();
  useCheckoutStore.setState({
    checkoutFees: {
      status: "ready",
      orderType: "delivery",
      packagingFee: 15,
      deliveryFee: 57,
      deliveryQuoteId: "q_pin_a",
      provider: "borzo",
      expiresAt: Date.now() + 60_000,
      storeId: "store_a",
      branchId: null,
      dropLat: 19.076,
      dropLng: 72.8777,
    },
  });
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
});

describe("useCheckoutFees drop-pin binding on the view", () => {
  it("disables payEnabled on the old ready quote immediately when selected address changes", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const onResult = (r: UseCheckoutFeesResult) => {
      latest = r;
    };
    root = createRoot(host);
    await act(async () => root!.render(<Probe onResult={onResult} />));

    expect(latest!.view.payEnabled).toBe(true);
    expect(latest!.view.deliveryQuoteId).toBe("q_pin_a");

    // Switch address selection WITHOUT touching checkoutFees.checkoutFees
    // (simulating the render before the re-quote effect / response).
    fixture.selectedId = "addr_b";
    await act(async () => root!.render(<Probe onResult={onResult} />));

    expect(latest!.state.status).toBe("ready");
    expect(latest!.view.payEnabled).toBe(false);
    expect(latest!.view.status).toBe("loading");
    expect(latest!.view.deliveryQuoteId).toBeNull();

    // Switch back to address A: the still-unexpired quote for A is valid again.
    fixture.selectedId = "addr_a";
    await act(async () => root!.render(<Probe onResult={onResult} />));
    expect(latest!.view.payEnabled).toBe(true);
  });
});
