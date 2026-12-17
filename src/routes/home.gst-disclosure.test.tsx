/** @vitest-environment jsdom */
/**
 * W4-R1-F2 / W4-R2-F3 — the GST-exclusive price disclosure must appear on the
 * Home price rails.
 *
 * Menu already qualifies every listed price with `GST_EXCLUSIVE_PRICE_NOTE`
 * (prices exclude GST; 5% is added at checkout). Home's best-seller and combo
 * rails showed bare ₹ prices, so a listed ₹X read as the final payable. The
 * note is single-sourced from `shared/pricing/gstDisclosure` and rendered once
 * above the Home price list — never retyped on the screen.
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HomeBundle } from "@/features/home/models";

const fixture = vi.hoisted(() => ({
  navigate: vi.fn(),
  getHome: vi.fn(),
  storeId: "store-1" as string,
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: Record<string, unknown>) => ({ options }),
  useNavigate: () => fixture.navigate,
  Link: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock("@/shared/layouts/AppShell", () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => <main>{children}</main>,
}));
vi.mock("@/shared/hooks/useOnlineStatus", () => ({ useOnlineStatus: vi.fn() }));
vi.mock("@/core/state/appConfigStore", () => ({
  selectObservedOffline: (s: {
    isOnline: boolean;
    connectionStatusKnown?: boolean;
    browserOnlineEvidence?: boolean | null;
  }) => !s.isOnline && (s.connectionStatusKnown === true || s.browserOnlineEvidence === false),
  useAppConfig: (selector: (state: { isOnline: boolean }) => unknown) =>
    selector({ isOnline: true }),
}));
vi.mock("@/features/stores/state/storeStore", () => ({
  useStoreSelection: (
    selector: (state: { activeStore: { id: string } | null; isHydrated: boolean }) => unknown,
  ) => selector({ activeStore: { id: fixture.storeId }, isHydrated: true }),
}));
vi.mock("@/features/auth/state/authStore", () => ({
  selectIsAuthenticated: (state: { user: { id: string } | null }) => Boolean(state.user),
  useAuthStore: Object.assign(
    (selector: (state: { user: { id: string } | null }) => unknown) => selector({ user: null }),
    { getState: () => ({ user: null }) },
  ),
}));
vi.mock("@/features/cart/components/FloatingCartBar", () => ({ FloatingCartBar: () => null }));
vi.mock("@/features/home/components/BrandHeader", () => ({ BrandHeader: () => null }));
vi.mock("@/features/home/components/BannerCarousel", () => ({ BannerCarousel: () => null }));
vi.mock("@/features/home/components/CategoryGrid", () => ({
  CategoryGrid: ({ categories }: { categories: { id: string }[] }) => (
    <div data-testid="home-categories">{categories.map(({ id }) => id).join(",")}</div>
  ),
}));
vi.mock("@/features/home/components/HorizontalRail", () => ({
  HorizontalRail: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock("@/features/home/components/SectionHeader", () => ({ SectionHeader: () => null }));
vi.mock("@/features/home/components/BestSellerCard", () => ({
  BestSellerCard: ({ product }: { product: { name: string; price: number } }) => (
    <article data-testid="best-seller-card">
      {product.name} ₹{product.price}
    </article>
  ),
}));
vi.mock("@/features/home/components/ComboCard", () => ({
  ComboCard: ({ combo }: { combo: { name: string; price: number } }) => (
    <article data-testid="combo-card">
      {combo.name} ₹{combo.price}
    </article>
  ),
}));
vi.mock("@/features/home/components/FavoritesRail", () => ({ FavoritesRail: () => null }));
vi.mock("@/features/home/components/HomeSkeleton", () => ({
  HomeSkeleton: () => <div>Home loading</div>,
}));
vi.mock("@/shared/components/feedback/FailureState", () => ({
  FailureState: ({ title }: { title?: string }) => <div role="alert">{title}</div>,
}));
vi.mock("@/shared/components/feedback/PetpoojaSyncPlaceholder", () => ({
  PetpoojaSyncPlaceholder: () => <div>Outlet menu not published</div>,
}));
vi.mock("@/features/home/repositories/HomeRepository", () => ({
  homeRepository: { getHome: fixture.getHome },
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

import { useHomeStore } from "@/features/home/state/homeStore";
import { GST_EXCLUSIVE_PRICE_NOTE } from "@/shared/pricing/gstDisclosure";
import { Route } from "./home";

const HomePage = (
  Route as unknown as {
    options: { component: React.ComponentType };
  }
).options.component;

const bundleWithPrices: HomeBundle = {
  banners: [],
  categories: [{ id: "cat_burgers", name: "Burgers", order: 1, itemCount: 2 }],
  featuredOffers: [],
  bestSellers: [
    {
      id: "prod_best",
      name: "Smashed Classic",
      price: 149,
    } as unknown as HomeBundle["bestSellers"][number],
  ],
  popularCombos: [
    {
      id: "combo_1",
      name: "Classic Meal",
      price: 249,
    } as unknown as HomeBundle["popularCombos"][number],
  ],
  recommendations: [],
  quickReorder: [],
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  useHomeStore.getState().reset();
  fixture.getHome.mockReset();
  fixture.getHome.mockImplementation(() => new Promise(() => {}));
  fixture.storeId = "store-1";
  useHomeStore.setState({
    status: "ready",
    bundle: bundleWithPrices,
    lastLoadedStoreId: "store-1",
    lastLoadedUserId: null,
    error: null,
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  const mountedRoot = root;
  if (mountedRoot) await act(async () => mountedRoot.unmount());
  root = null;
  container?.remove();
  container = null;
  vi.clearAllMocks();
});

describe("Home route — GST-exclusive disclosure on the price rails", () => {
  it("renders the single-sourced GST note alongside the priced rails", async () => {
    await act(async () => {
      root!.render(<HomePage />);
    });

    const note = container!.querySelector('[data-testid="home-gst-note"]');
    expect(note).not.toBeNull();
    expect(note!.textContent).toBe(GST_EXCLUSIVE_PRICE_NOTE);
    // The note is rendered exactly once, not per card / per rail.
    expect(container!.querySelectorAll('[data-testid="home-gst-note"]')).toHaveLength(1);
    // Prices ARE on this surface, so the disclosure has something to qualify.
    expect(container!.textContent).toContain("Smashed Classic ₹149");
    expect(container!.textContent).toContain("Classic Meal ₹249");
    // Never a locally retyped "5%" string.
    expect(GST_EXCLUSIVE_PRICE_NOTE).toContain("5%");
  });
});
