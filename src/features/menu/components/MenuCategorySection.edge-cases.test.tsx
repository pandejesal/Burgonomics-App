/** @vitest-environment jsdom */
/**
 * Edge cases: blank category names (empty aria-labelledby heading + garbled
 * copy) and long unbreakable names overflowing the heading row.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    to,
    params: _params,
    className,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    className?: string;
    children?: React.ReactNode;
  }) => (
    <a href={String(to)} className={className} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock("@/features/favorites/components/FavoriteHeart", () => ({
  FavoriteHeart: () => <div data-testid="favorite-heart" />,
}));
vi.mock("@/features/cart/state/cartStore", () => {
  const state: { lines: Array<Record<string, unknown>> } = { lines: [] };
  const useCartStore = Object.assign((selector: (s: typeof state) => unknown) => selector(state), {
    getState: () => state,
    setState: (patch: Partial<typeof state>) => Object.assign(state, patch),
  });
  return { useCartStore };
});
vi.mock("@/features/cart/repositories/CartRepository", () => ({
  cartRepository: { updateQuantity: vi.fn(), removeLine: vi.fn() },
}));
vi.mock("@/core/services/haptics", () => ({ HapticService: { impact: vi.fn() } }));
vi.mock("@/core/services/audio", () => ({ AudioService: { playClick: vi.fn() } }));

import { MenuCategorySection } from "./MenuCategorySection";
import type { MenuCategoryModel } from "../models";
import type { MenuCategoryBucket } from "../state/menuSnapshot";

const emptyBucket: MenuCategoryBucket = {
  items: [],
  page: 1,
  pageSize: 20,
  total: 0,
  hasMore: false,
  loading: false,
};

const render = (category: MenuCategoryModel): HTMLElement => {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(
    <MenuCategorySection
      category={category}
      bucket={emptyBucket}
      viewMode="list"
      stickyOffset={96}
      isActive={false}
      onRegister={vi.fn()}
      onVisible={vi.fn()}
      onLoadMore={vi.fn()}
      onAdd={vi.fn()}
    />,
  );
  document.body.append(host);
  return host;
};

afterEach(() => {
  document.body.innerHTML = "";
});

describe("MenuCategorySection — name edge cases", () => {
  it("blank name falls back so aria-labelledby names the section and copy stays grammatical", () => {
    const host = render({ id: "cat_blank", name: "   ", itemCount: 0 });
    const section = host.querySelector("section")!;
    const labelledBy = section.getAttribute("aria-labelledby")!;
    const heading = host.querySelector("h2")!;
    expect(heading.id).toBe(labelledBy);
    expect(heading.textContent).toBe("Untitled category");
    expect(host.textContent).toContain("No items are available in Untitled category right now.");
    expect(host.textContent).not.toContain("in  right now");
  });

  it("trims surrounding whitespace from a real name", () => {
    const host = render({ id: "cat_pad", name: "  Burgers  ", itemCount: 0 });
    expect(host.querySelector("h2")!.textContent).toBe("Burgers");
  });

  it("long unbreakable name can shrink and wrap inside the heading row, count stays put", () => {
    const longName = "A".repeat(80);
    const host = render({ id: "cat_long", name: longName, itemCount: 3 });
    const heading = host.querySelector("h2")!;
    const tokens = heading.className.split(/\s+/);
    expect(tokens).toContain("min-w-0");
    expect(tokens).toContain("[overflow-wrap:anywhere]");
    expect(heading.textContent).toBe(longName);
    const count = Array.from(host.querySelectorAll("span")).find((el) =>
      el.textContent?.includes("3 items"),
    )!;
    expect(count.className.split(/\s+/)).toContain("shrink-0");
  });
});
