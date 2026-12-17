/** @vitest-environment jsdom */
/**
 * Double-tap on "Add To Cart" added the item twice: the handler awaited the
 * cart repository with no in-flight guard, and the CTA stayed enabled until
 * navigation landed. The page now mirrors BestSellerCard — a busy ref fences
 * same-tick double taps and the CTA disables while adding.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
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
        name: "Test Burger",
        description: "Tasty",
        price: 199,
        veg: true,
        inStock: true,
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

describe("product page Add To Cart double-tap", () => {
  beforeEach(() => {
    fixture.addItem.mockReset();
    fixture.navigate.mockReset();
  });

  it("adds once and disables the CTA while the add is in flight", async () => {
    let releaseAdd!: (v: { success: boolean }) => void;
    fixture.addItem.mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseAdd = resolve;
        }),
    );

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<Page />);
    });

    const cta = [...container.querySelectorAll("button")].find((b) =>
      (b.textContent ?? "").includes("Add To Cart"),
    );
    expect(cta, "Add To Cart CTA renders").toBeTruthy();

    // Two rapid taps before the repository resolves.
    await act(async () => {
      cta?.click();
    });
    await act(async () => {
      // Re-query: the mounted CTA is now the busy/disabled one.
      const busy = [...container.querySelectorAll("button")].find((b) =>
        (b.textContent ?? "").includes("Adding"),
      );
      expect(busy, "CTA shows Adding… while in flight").toBeTruthy();
      expect((busy as HTMLButtonElement).disabled).toBe(true);
      busy?.click();
      cta?.click();
    });

    expect(fixture.addItem).toHaveBeenCalledTimes(1);

    await act(async () => {
      releaseAdd({ success: true });
    });
    expect(fixture.addItem).toHaveBeenCalledTimes(1);

    await act(async () => root.unmount());
    container.remove();
  });
});
