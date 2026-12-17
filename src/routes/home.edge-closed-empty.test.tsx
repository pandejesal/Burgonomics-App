/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HomeBundle } from "@/features/home/models";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({
  navigate: vi.fn(),
  home: {
    status: "ready" as string,
    bundle: null as HomeBundle | null,
    error: null as string | null,
    lastLoadedStoreId: "s1" as string | null,
    lastLoadedUserId: null as string | null,
    load: vi.fn(async () => undefined),
  },
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (o: Record<string, unknown>) => ({ options: o }),
  useNavigate: () => fixture.navigate,
  Link: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock("@/shared/layouts/AppShell", () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => <main>{children}</main>,
}));
vi.mock("@/shared/components/feedback/EmptyState", () => ({ EmptyState: () => null }));
vi.mock("@/shared/components/feedback/FailureState", () => ({
  FailureState: ({ title }: { title?: string }) => <div role="alert">{title}</div>,
}));
vi.mock("@/shared/components/feedback/PetpoojaSyncPlaceholder", () => ({
  PetpoojaSyncPlaceholder: () => <div>Outlet menu not published</div>,
}));
vi.mock("@/shared/components/feedback/KitchenClosedBanner", () => ({
  KitchenClosedBanner: () => <div role="status">Kitchen closed banner</div>,
}));
vi.mock("@/features/stores/state/storeStore", () => ({
  useStoreSelection: (select: (s: unknown) => unknown) =>
    select({ activeStore: { id: "s1" }, isHydrated: true }),
}));
vi.mock("@/features/auth/state/authStore", () => ({
  useAuthStore: (select: (s: unknown) => unknown) => select({ user: null }),
}));
vi.mock("@/features/home", () => ({
  useHomeStore: (select: (s: typeof fixture.home) => unknown) => select(fixture.home),
}));
vi.mock("@/core/state/appConfigStore", () => ({
  selectObservedOffline: (s: {
    isOnline: boolean;
    connectionStatusKnown?: boolean;
    browserOnlineEvidence?: boolean | null;
  }) => !s.isOnline && (s.connectionStatusKnown === true || s.browserOnlineEvidence === false),
  useAppConfig: (select: (s: { isOnline: boolean }) => unknown) => select({ isOnline: true }),
}));
vi.mock("@/features/home/components/BrandHeader", () => ({ BrandHeader: () => null }));
vi.mock("@/features/home/components/BannerCarousel", () => ({ BannerCarousel: () => null }));
vi.mock("@/features/home/components/CategoryGrid", () => ({
  CategoryGrid: ({ categories }: { categories: { name: string }[] }) => (
    <div>{categories.map((c) => c.name).join(",")}</div>
  ),
}));
vi.mock("@/features/home/components/HorizontalRail", () => ({
  HorizontalRail: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock("@/features/home/components/SectionHeader", () => ({ SectionHeader: () => null }));
vi.mock("@/features/home/components/BestSellerCard", () => ({ BestSellerCard: () => null }));
vi.mock("@/features/home/components/ComboCard", () => ({ ComboCard: () => null }));
vi.mock("@/features/home/components/HomeSkeleton", () => ({
  HomeSkeleton: () => <div>Home loading</div>,
}));
vi.mock("@/features/home/components/HomeAnnouncements", () => ({ HomeAnnouncements: () => null }));
vi.mock("@/features/home/components/FavoritesRail", () => ({ FavoritesRail: () => null }));
vi.mock("@/features/cart/components/FloatingCartBar", () => ({ FloatingCartBar: () => null }));

import { Route } from "./home";

const HomePage = (Route as unknown as { options: { component: React.ComponentType } }).options
  .component;

const base: HomeBundle = {
  banners: [],
  categories: [
    { id: "c1", name: "Burgers", order: 1, itemCount: 3 } as HomeBundle["categories"][number],
  ],
  featuredOffers: [],
  bestSellers: [],
  popularCombos: [],
  recommendations: [],
  quickReorder: [],
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;

async function mount(): Promise<string> {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root!.render(<HomePage />));
  return container.textContent ?? "";
}

beforeEach(() => {
  vi.clearAllMocks();
  fixture.home.status = "ready";
  fixture.home.bundle = base;
  fixture.home.error = null;
  fixture.home.lastLoadedStoreId = "s1";
  fixture.home.lastLoadedUserId = null;
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  container?.remove();
  container = null;
});

describe("Home edge cases: closed store + empty catalog", () => {
  it("shows the kitchen-closed banner on Home (Menu/Cart/Checkout already do)", async () => {
    const text = await mount();
    expect(text).toContain("Kitchen closed banner");
    expect(text).toContain("Burgers");
  });

  it("ready bundle with no Home-visible section is an honest empty state, not a blank shell", async () => {
    fixture.home.bundle = {
      ...base,
      categories: [],
      featuredOffers: [{ id: "offer-1" } as HomeBundle["featuredOffers"][number]],
    };
    const text = await mount();
    expect(text).toContain("Outlet menu not published");
    expect(text).not.toContain("Home loading");
  });

  it("control: visible catalog still renders (no blanket empty state)", async () => {
    const text = await mount();
    expect(text).toContain("Burgers");
    expect(text).not.toContain("Outlet menu not published");
  });
});
