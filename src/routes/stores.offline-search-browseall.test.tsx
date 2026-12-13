/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Fresh hunt: offline search failure + browse-all (no location) search.
 *  1. A rejected searchStores() (offline) must clear "Searching…" and show the
 *     retryable search failure — never spin forever.
 *  2. With no location, "Browse all outlets" shows the directory; searching
 *     there must not filter matches to a false "no stores match" empty state.
 */

const ORIGIN = { lat: 0, lng: 0 };
const atKm = (km: number) => ({ lat: km / 111.19, lng: 0 });

const fixture = vi.hoisted(() => {
  const state: any = {
    activeStore: null,
    recentStores: [],
    searchHistory: [],
    stores: [],
    status: "ready",
    coords: null,
    error: null,
    fulfillment: "delivery",
    loadStores: () => Promise.resolve(),
    loadNearby: () => Promise.resolve(),
    refresh: () => Promise.resolve(),
    searchStores: () => Promise.resolve([]),
    setActiveStore: () => undefined,
    setFulfillment: () => undefined,
    addSearchTerm: () => undefined,
  };
  const permission: any = {
    status: "granted",
    coords: { lat: 0, lng: 0 },
    error: null,
    request: () =>
      Promise.resolve({ status: permission.status, coords: permission.coords ?? undefined }),
  };
  return {
    state,
    permission,
    cart: { clear: () => Promise.resolve() },
    address: null as any,
    addressState: { addresses: [] as any[], selectedId: null as string | null },
  };
});

const outlet = (id: string, km: number) => ({
  id,
  name: `Outlet ${id}`,
  address: "",
  city: "",
  area: "",
  ...atKm(km),
  phone: "",
  imageUrl: null,
  hours: null,
  isOpen: undefined,
  isBusy: false,
  isRecentlyOpened: false,
  supports: { delivery: true, takeaway: true, dineIn: true },
  etaMinutes: null,
});

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: Record<string, unknown>) => ({ options }),
  useNavigate: () => vi.fn(),
}));
vi.mock("@/shared/layouts/AppShell", () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => <main>{children}</main>,
}));
vi.mock("@/features/stores", () => ({
  StoreCard: ({ store }: { store: { id: string } }) => (
    <div data-testid="store-card" data-store-id={store.id} />
  ),
  NearestStoreSheet: () => null,
  FulfillmentSheet: () => null,
  useStoreSelection: Object.assign(() => fixture.state, {
    getState: () => fixture.state,
  }),
  storeSupportsFulfillment: () => true,
  useLocationPermission: () => fixture.permission,
  coordsStorageKey: () => "burg.cached_coords",
}));
vi.mock("@/features/addresses/state/addressStore", () => ({
  useAddressStore: (selector: (s: any) => unknown) => selector(fixture.addressState),
  selectSelectedAddress: () => fixture.address,
  selectAddresses: (s: any) => s.addresses,
}));
vi.mock("@/features/cart", () => ({
  cartRepository: fixture.cart,
  useCartStore: (selector: (s: any) => unknown) => selector({ items: [], storeId: null }),
  selectHasItems: (s: any) => s.items.length > 0,
}));
vi.mock("sonner", () => {
  const toast: any = vi.fn();
  toast.success = vi.fn();
  toast.error = vi.fn();
  return { toast };
});

import { Route } from "./stores";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement;
let root: Root;

async function renderRoute() {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const Component = (Route as any).options.component as React.ComponentType;
  await act(async () => {
    root.render(<Component />);
  });
}

const text = () => container.textContent ?? "";
const cards = () =>
  Array.from(container.querySelectorAll("[data-store-id]")).map((el) =>
    el.getAttribute("data-store-id"),
  );

async function typeQuery(q: string) {
  const input = container.querySelector('input[type="search"]') as HTMLInputElement | null;
  expect(input, "search input").not.toBeNull();
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter!.call(input, q);
    input!.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function flushDebounce() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 350));
  });
}

async function clickByText(label: string) {
  const btn = Array.from(container.querySelectorAll("button")).find((b) =>
    b.textContent?.includes(label),
  ) as HTMLElement | undefined;
  expect(btn, `button "${label}"`).toBeDefined();
  await act(async () => {
    btn!.click();
  });
}

beforeEach(() => {
  fixture.state.stores = [outlet("near", 1)];
  fixture.state.recentStores = [];
  fixture.state.searchHistory = [];
  fixture.state.status = "ready";
  fixture.state.coords = null;
  fixture.state.error = null;
  fixture.state.fulfillment = "delivery";
  fixture.state.activeStore = null;
  fixture.state.searchStores = () => Promise.resolve([]);
  fixture.permission.status = "granted";
  fixture.permission.coords = ORIGIN;
  fixture.address = null;
  fixture.addressState = { addresses: [], selectedId: null };
  fixture.state.setFulfillment = vi.fn((m: string | null) => {
    fixture.state.fulfillment = m;
  });
  fixture.state.setActiveStore = vi.fn();
});

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  container?.remove();
  vi.clearAllMocks();
});

describe("offline search rejection", () => {
  it("clears Searching… and shows a retryable search failure (directory stays)", async () => {
    fixture.state.searchStores = vi.fn(() => Promise.reject(new Error("Failed to fetch")));
    await renderRoute();
    expect(cards()).toContain("near");

    await typeQuery("near");
    await flushDebounce();

    expect(text()).not.toMatch(/Searching…/);
    expect(text()).toMatch(/We couldn't search stores/);
    expect(text()).toMatch(/offline/i);
    // Loaded directory remains visible under the search error.
    expect(cards()).toContain("near");
    expect(text()).not.toMatch(/No stores in your area match/);
  });
});

describe("browse-all search without a location", () => {
  it("shows matching stores instead of a false empty result", async () => {
    fixture.permission.status = "denied";
    fixture.permission.coords = null;
    fixture.state.stores = [outlet("matched", 40)];
    fixture.state.searchStores = vi.fn(() => Promise.resolve([outlet("matched", 40)]));
    await renderRoute();

    await clickByText("Browse all outlets");
    expect(cards()).toContain("matched");

    await typeQuery("matched");
    await flushDebounce();

    expect(cards()).toEqual(["matched"]);
    expect(text()).not.toMatch(/No stores in your area match/);
    expect(text()).not.toMatch(/0 results/);
  });
});
