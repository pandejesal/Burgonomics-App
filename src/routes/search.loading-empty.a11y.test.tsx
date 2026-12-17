/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({
  activeStore: { id: "str_search", name: "Vesu Outlet" } as { id: string; name: string } | null,
  query: "burger",
  status: "loading" as string,
  results: [
    {
      id: "prod_burger",
      name: "Classic Burger",
      description: "Smashed patty, house sauce",
      price: 199,
      veg: true,
      customizable: false,
      imageUrl: null,
      fallbackImageUrl: null,
      badges: [],
    },
  ],
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: (path: string) => (opts: Record<string, unknown>) => ({
    ...opts,
    options: opts,
    _$path: path,
    useSearch: () => ({ filter: "bestseller" }),
  }),
  useNavigate: () => vi.fn(),
  Link: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock("@/shared/layouts/AppShell", () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => <main>{children}</main>,
}));
vi.mock("@/shared/hooks/useHydrated", () => ({ useHydrated: () => true }));
vi.mock("@/core/services/haptics", () => ({
  HapticService: { impact: vi.fn(async () => {}), selection: vi.fn(), notification: vi.fn() },
}));
vi.mock("@/features/stores/state/storeStore", () => ({
  useStoreSelection: (select: (s: unknown) => unknown) =>
    select({ activeStore: fixture.activeStore }),
}));
vi.mock("@/features/menu/state/searchStore", () => {
  const state = {
    get query() {
      return fixture.query;
    },
    get status() {
      return fixture.status;
    },
    get results() {
      return fixture.results;
    },
    suggestions: [],
    recent: [],
    trending: [],
    kind: "all",
    error: null,
    total: fixture.results.length,
    pageSize: 30,
    loadingMore: false,
    loadMore: vi.fn(async () => {}),
    lastUrlSyncedQuery: undefined,
    markUrlSynced: vi.fn(),
    setQuery: vi.fn(),
    setKind: vi.fn(),
    submit: vi.fn(async () => {}),
    fetchSuggestions: vi.fn(async () => {}),
    fetchTrending: vi.fn(async () => {}),
    removeRecent: vi.fn(),
    clearRecent: vi.fn(),
    persist: { rehydrate: vi.fn() },
  };
  return {
    useSearchStore: Object.assign((select: (s: typeof state) => unknown) => select(state), {
      persist: state.persist,
    }),
  };
});
vi.mock("@/features/cart", () => ({
  cartRepository: { addItem: vi.fn(async () => ({ success: true })) },
  FloatingCartBar: () => null,
}));
vi.mock("@/features/menu/components/MenuSkeleton", () => ({
  MenuSkeleton: () => <div aria-hidden>Searching skeleton</div>,
}));
vi.mock("@/features/menu/components/MenuProductCard", () => ({
  MenuProductCard: ({ product }: { product: { name: string } }) => <div>{product.name}</div>,
}));
vi.mock("@/features/menu/components/ProductCustomizerModal", () => ({
  ProductCustomizerModal: () => null,
}));

import { Route as SearchRoute } from "./search";

const SearchPage = (SearchRoute as unknown as { options: { component: React.ComponentType } })
  .options.component;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  fixture.activeStore = { id: "str_search", name: "Vesu Outlet" };
  fixture.query = "burger";
  fixture.status = "loading";
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

async function mount() {
  await act(async () => root.render(<SearchPage />));
}

describe("search loading/empty accessibility", () => {
  it("announces searching in an sr-only live region while loading", async () => {
    await mount();

    const status = container.querySelector('[role="status"]');
    expect(status?.textContent).toContain("Searching the menu");
    expect(status?.className.split(/\s+/)).toContain("sr-only");
    expect(container.querySelector("[aria-busy='true']")).not.toBeNull();
  });

  it("shows only the choose-outlet empty state when no store is selected (idle)", async () => {
    fixture.activeStore = null;
    fixture.status = "idle";
    fixture.query = "";
    await mount();

    expect(container.textContent).toContain("Choose an outlet first");
    expect(container.textContent).not.toContain("Search the 100% Pure Veg Menu");
  });

  it("shows only the choose-outlet empty state when no store is selected (filtered-empty)", async () => {
    fixture.activeStore = null;
    fixture.status = "ready";
    await mount();

    expect(container.textContent).toContain("Choose an outlet first");
    expect(container.textContent).not.toContain("No matching items for this filter");
  });
});
