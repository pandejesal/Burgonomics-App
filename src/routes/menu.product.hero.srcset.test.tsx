/** @vitest-environment jsdom */
/**
 * The product hero is the full-bleed 4:3 photo at the top of the detail page,
 * up to 560px wide. It used to download the 900-1200px original; it now offers
 * the 384/768 WebP candidates with a `sizes` that matches the page's real cap.
 */
import { describe, it, expect, vi } from "vitest";
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({
  addItem: vi.fn(),
  navigate: vi.fn(),
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (opts: Record<string, unknown>) => ({
    ...opts,
    options: opts,
    useParams: () => ({ productId: "prod_1" }),
  }),
  useNavigate: () => fixture.navigate,
}));

vi.mock("@/shared/layouts/AppShell", () => ({
  AppShell: ({
    children,
    bottomSlot,
  }: {
    children: React.ReactNode;
    bottomSlot?: React.ReactNode;
  }) => (
    <main>
      {children}
      {bottomSlot}
    </main>
  ),
}));

vi.mock("@/features/stores/state/storeStore", () => ({
  useStoreSelection: (selector: (state: unknown) => unknown) =>
    selector({ activeStore: { id: "store-1" } }),
}));

vi.mock("@/features/cart/repositories/CartRepository", () => ({
  cartRepository: { addItem: fixture.addItem },
}));

vi.mock("@/features/menu/state/menuStore", () => ({
  useMenuStore: (selector: (state: unknown) => unknown) =>
    selector({ pushRecentlyViewed: vi.fn() }),
}));

vi.mock("@/features/menu/repositories/MenuRepository", () => ({
  menuRepository: {
    getProduct: vi.fn(async () => ({
      success: true,
      data: {
        id: "prod_1",
        categoryId: "burgers",
        name: "Hero Burger",
        description: "Tasty",
        price: 199,
        veg: true,
        inStock: true,
        imageUrl: "/images/menu/classic-burgers/hero-burger.jpg",
        imageUrls: [],
        customizations: [],
      },
    })),
    listRelatedProducts: vi.fn(async () => ({ success: true, data: [] })),
  },
}));

vi.mock("@/core/services/haptics", () => ({
  HapticService: { impact: vi.fn() },
}));

import { Route } from "./menu.product.$productId";

const Page = (Route as unknown as { options: { component: React.ComponentType } }).options
  .component;

describe("product page hero photo", () => {
  it("serves 384/768 candidates at the page's real hero width", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<Page />);
    });

    const hero = container.querySelector("img");
    expect(hero, "hero photo renders").toBeTruthy();
    expect(hero!.getAttribute("src")).toBe("/images/menu/classic-burgers/hero-burger.jpg");
    expect(hero!.getAttribute("srcset")).toBe(
      "/images/menu/web/classic-burgers-hero-burger-384.webp 384w, " +
        "/images/menu/web/classic-burgers-hero-burger-768.webp 768w",
    );
    expect(hero!.getAttribute("sizes")).toBe("(min-width: 560px) 560px, 100vw");
    expect(hero!.getAttribute("decoding")).toBe("async");

    await act(async () => root.unmount());
    container.remove();
  });
});
