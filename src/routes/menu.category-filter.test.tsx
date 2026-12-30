/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Product } from "@/features/menu/models";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({
  search: {} as Record<string, unknown>,
  navigate: vi.fn(),
  listCategories: vi.fn(),
  listProducts: vi.fn(),
  getProduct: vi.fn(),
  subscribeCategories: vi.fn(() => () => {}),
  subscribeStoreProducts: vi.fn(() => () => {}),
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: Record<string, unknown>) => ({
    options,
    useSearch: () => fixture.search,
    useParams: () => ({}),
  }),
  useNavigate: () => fixture.navigate,
  Link: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
}));

vi.mock("@/shared/layouts/AppShell", () => ({
  AppShell: ({
    children,
    rightSlot,
  }: {
    children: React.ReactNode;
    rightSlot?: React.ReactNode;
  }) => (
    <main>
      {rightSlot}
      {children}
    </main>
  ),
}));

vi.mock("@/features/stores/state/storeStore", () => {
  const selection = {
    activeStore: { id: "store-hl", name: "HL Road" },
    isHydrated: true,
  };
  return {
    useStoreSelection: (select: (state: unknown) => unknown) => select(selection),
  };
});

vi.mock("@/features/cart", () => ({
  cartRepository: { addItem: vi.fn(async () => ({ success: true, data: {} })) },
  FloatingCartBar: () => null,
}));

vi.mock("@/features/menu/repositories/MenuRepository", () => ({
  menuRepository: {
    listCategories: fixture.listCategories,
    listProducts: fixture.listProducts,
    getProduct: fixture.getProduct,
    subscribeCategories: fixture.subscribeCategories,
    subscribeStoreProducts: fixture.subscribeStoreProducts,
  },
}));

vi.mock("@/features/menu/services/menuService", () => ({ invalidateMenuCache: vi.fn() }));

vi.mock("@/features/menu/components/MenuProductCard", () => ({
  MenuProductCard: ({ product }: { product: Product }) => (
    <article
      data-testid="product-card"
      data-category-id={product.categoryId}
      data-product-id={product.id}
    >
      {product.name}
    </article>
  ),
}));

vi.mock("@/features/menu/components/ProductCustomizerModal", () => ({
  ProductCustomizerModal: () => null,
}));
vi.mock("@/shared/components/feedback/PetpoojaSyncPlaceholder", () => ({
  PetpoojaSyncPlaceholder: () => <div data-testid="sync-placeholder" />,
}));
vi.mock("@/shared/components/feedback/KitchenClosedBanner", () => ({
  KitchenClosedBanner: () => null,
}));
vi.mock("@/core/state/appConfigStore", () => ({
  selectObservedOffline: () => false,
  useAppConfig: (select: (state: unknown) => unknown) =>
    select({ isOnline: true, reconnectEpoch: 0 }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/core/services/haptics", () => ({
  HapticService: { impact: vi.fn().mockResolvedValue(undefined), selection: vi.fn() },
}));

import { useMenuStore } from "@/features/menu/state/menuStore";
import { Route } from "./menu.index";

const Page = (Route as unknown as { options: { component: React.ComponentType } }).options
  .component;

class FakeIntersectionObserver {
  readonly elements: Element[] = [];
  constructor(private readonly callback: IntersectionObserverCallback) {}
  observe(element: Element) {
    this.elements.push(element);
  }
  unobserve() {}
  disconnect() {}
  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
  trigger() {
    this.callback(
      this.elements.map(
        (target) => ({ isIntersecting: true, target }) as IntersectionObserverEntry,
      ),
      this as unknown as IntersectionObserver,
    );
  }
}

// HL Road-shaped ids from products.categoryId.
const categories = [
  { id: "shakes", name: "Shakes", order: 1, itemCount: 4 },
  { id: "coolers", name: "Coolers", order: 2, itemCount: 4 },
  { id: "cold-coffee", name: "Cold Coffee", order: 3, itemCount: 3 },
  { id: "classic-burgers", name: "Classic Burgers", order: 4, itemCount: 7 },
  { id: "ufo-burgers", name: "UFO Burgers", order: 5, itemCount: 3 },
  { id: "sides", name: "Sides", order: 6, itemCount: 6 },
];

let container: HTMLDivElement;
let root: Root;
const rectTops: Record<string, number> = {};

const nextFrame = () =>
  new Promise<void>((resolve) => {
    if (typeof window.requestAnimationFrame === "function") {
      window.requestAnimationFrame(() => resolve());
    } else {
      setTimeout(resolve, 0);
    }
  });

const flush = async () => {
  for (let i = 0; i < 16; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  for (let i = 0; i < 16; i += 1) await Promise.resolve();
  await nextFrame();
  await nextFrame();
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
};

async function renderPage() {
  await act(async () => {
    root.render(<Page />);
  });
  await act(flush);
}

async function applySearch(next: Record<string, unknown>) {
  await act(async () => {
    fixture.search = { ...next };
    root.render(<Page />);
  });
  await act(flush);
}

function renderedCategoryIds(): string[] {
  return Array.from(container.querySelectorAll("[data-menu-category]")).map((el) =>
    el.getAttribute("data-menu-category")!,
  );
}

function chip(categoryId: string): HTMLButtonElement {
  return container.querySelector<HTMLButtonElement>(
    `[data-category-id="${categoryId}"].rounded-full`,
  )!;
}

beforeEach(() => {
  vi.clearAllMocks();
  (globalThis as Record<string, unknown>).IntersectionObserver = FakeIntersectionObserver;
  fixture.search = {};
  useMenuStore.getState().reset();

  fixture.listCategories.mockResolvedValue({ success: true, data: categories });
  fixture.listProducts.mockImplementation(
    async (_storeId: string, categoryId: string, page: number) => ({
      success: true,
      data: {
        items: [
          {
            id: `${categoryId}-item-${page}`,
            categoryId,
            name: `${categoryId} item ${page}`,
            price: 120,
            veg: true,
            inStock: true,
          },
        ],
        page,
        pageSize: 20,
        total: 1,
      },
    }),
  );

  for (const c of categories) rectTops[c.id] = 0;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    const id = this.getAttribute("data-menu-category");
    const top = id && id in rectTops ? rectTops[id] : 0;
    return {
      top,
      bottom: top + 240,
      left: 0,
      right: 300,
      width: 300,
      height: id ? 240 : 0,
      x: 0,
      y: top,
      toJSON: () => ({}),
    } as DOMRect;
  });
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  vi.spyOn(window, "scrollBy").mockImplementation(() => {});

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe("/menu category shortcut filter and repeat navigation", () => {
  it("Shakes & Drinks multi-category URL renders ALL member categories and cold-coffee items, and nothing outside", async () => {
    fixture.search = { category: "shakes,coolers,cold-coffee" };
    await renderPage();

    expect(renderedCategoryIds()).toEqual(["shakes", "coolers", "cold-coffee"]);
    const productCards = Array.from(
      container.querySelectorAll<HTMLElement>('[data-testid="product-card"]'),
    );
    const renderedProductCategoryIds = new Set(
      productCards.map((card) => card.getAttribute("data-category-id")),
    );
    for (const id of renderedProductCategoryIds) {
      expect(["shakes", "coolers", "cold-coffee"]).toContain(id);
    }
    // Cold Coffee is the 3rd member — previously unreachable from the shortcut.
    expect(renderedProductCategoryIds.has("cold-coffee")).toBe(true);
    expect(container.textContent).toContain("cold-coffee item 1");
    expect(container.textContent).toContain("3 categories in selection");

    // "Show full menu" clears the param and restores every category.
    const clearButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="clear-category-filter"]',
    )!;
    expect(clearButton).not.toBeNull();
    fixture.navigate.mockImplementation(
      (opts: { search?: (prev: Record<string, unknown>) => Record<string, unknown> }) => {
        if (opts?.search) fixture.search = opts.search(fixture.search);
      },
    );
    fixture.navigate.mockClear();
    await act(async () => clearButton.click());
    const lastNav = fixture.navigate.mock.calls.at(-1)?.[0] as {
      search: (prev: Record<string, unknown>) => Record<string, unknown>;
    };
    const nextSearch = lastNav.search(fixture.search);
    expect(nextSearch.category).toBeUndefined();
    await applySearch(nextSearch);
    expect(renderedCategoryIds()).toHaveLength(categories.length);
  });

  it("Burgers multi-category URL makes ufo-burgers items reachable", async () => {
    fixture.search = { category: "classic-burgers,ufo-burgers" };
    await renderPage();

    expect(renderedCategoryIds()).toEqual(["classic-burgers", "ufo-burgers"]);
    expect(container.textContent).toContain("ufo-burgers item 1");
    expect(container.textContent).not.toContain("shakes item");
  });

  it("unknown multi-category param shows an honest notice and the full menu, never a blank page", async () => {
    fixture.search = { category: "nope-a,nope-b" };
    await renderPage();

    expect(renderedCategoryIds()).toHaveLength(categories.length);
    expect(container.textContent).toContain("We couldn't find a category called");
  });

  it("single-category ?category=<id> keeps the continuous page and jumps to the section", async () => {
    fixture.search = { category: "cold-coffee" };
    await renderPage();

    expect(renderedCategoryIds()).toHaveLength(categories.length);
    expect(container.querySelector('[data-testid="clear-category-filter"]')).toBeNull();
    expect(chip("cold-coffee").getAttribute("aria-current")).toBe("true");
  });

  it("re-applies ?category=X after scrolling away instead of short-circuiting at appliedParamRef", async () => {
    // Chrome margin is 195px (stickyOffset default; zero-height rail in jsdom).
    categories.forEach((c, i) => {
      rectTops[c.id] = 195 + i * 300;
    });
    fixture.search = { category: "shakes" };
    await renderPage();

    const scrollSpy = window.scrollTo as unknown as ReturnType<typeof vi.fn>;
    scrollSpy.mockClear();

    // Simulate the browser emitting scroll at the landed position so the
    // programmatic jump guard observes arrival and releases.
    await act(async () => {
      window.dispatchEvent(new Event("scroll"));
      await nextFrame();
      await nextFrame();
    });

    // User manually scrolls down so 'coolers' is under the chrome (top = 195).
    categories.forEach((c, i) => {
      rectTops[c.id] = 195 + (i - 1) * 300;
    });
    await act(async () => {
      window.dispatchEvent(new Event("scroll"));
      await nextFrame();
      await nextFrame();
    });
    expect(useMenuStore.getState().activeCategoryId).toBe("coolers");
    expect(scrollSpy).not.toHaveBeenCalled();

    // Navigating to the SAME ?category=shakes URL id again must jump back.
    await applySearch({ category: "shakes" });
    expect(scrollSpy).toHaveBeenCalled();
  });

  it("repeat taps on a chip inside a multi-category filter always scroll (never a dead no-op)", async () => {
    fixture.search = { category: "shakes,coolers,cold-coffee" };
    await renderPage();

    const scrollSpy = window.scrollTo as unknown as ReturnType<typeof vi.fn>;
    scrollSpy.mockClear();

    await act(async () => chip("cold-coffee").click());
    await act(flush);
    const afterFirst = scrollSpy.mock.calls.length;
    expect(afterFirst).toBeGreaterThan(0);
    // Filter stays intact across a member chip tap.
    expect(renderedCategoryIds()).toEqual(["shakes", "coolers", "cold-coffee"]);

    await act(async () => chip("cold-coffee").click());
    await act(flush);
    expect(scrollSpy.mock.calls.length).toBeGreaterThan(afterFirst);
    expect(chip("cold-coffee").getAttribute("aria-current")).toBe("true");
  });
});
