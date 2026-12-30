import React from "react";
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { Product } from "@/features/menu/models";
import { MENU_DESCRIPTIONS } from "@/features/menu/services/menuDescriptions";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, ...rest }: { children?: React.ReactNode; [k: string]: unknown }) => (
    <a href="#p" {...(rest as Record<string, unknown>)}>
      {children}
    </a>
  ),
}));

vi.mock("@/features/favorites/components/FavoriteHeart", () => ({
  FavoriteHeart: () => null,
}));

import { MenuProductCard } from "./MenuProductCard";

function baseProduct(over: Partial<Product> = {}): Product {
  return {
    id: "p_hero",
    categoryId: "cat_burgers",
    name: "Hero Burger",
    description: "",
    price: 199,
    veg: true,
    inStock: true,
    ...over,
  } as Product;
}

describe("MenuProductCard owner-xlsx description fallback", () => {
  it("renders the owner-reviewed fallback when POS description is empty", () => {
    const html = renderToStaticMarkup(<MenuProductCard product={baseProduct()} layout="row" />);
    expect(html).toContain(MENU_DESCRIPTIONS["hero burger"]);
  });

  it("renders nothing extra for an unknown item whose POS description is empty", () => {
    const html = renderToStaticMarkup(
      <MenuProductCard product={baseProduct({ name: "Unmapped Custom Item XYZ" })} layout="row" />,
    );
    expect(html).not.toContain(MENU_DESCRIPTIONS["hero burger"]);
  });
});
