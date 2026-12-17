/** @vitest-environment jsdom */
/**
 * The best-seller rail is a fixed 200px column, so its photo slot width is
 * known exactly: 384 for 1x, 768 for retina. The rail used to download the
 * 900-1200px original for a 200px square.
 */
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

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
  useNavigate: () => vi.fn(),
}));
vi.mock("motion/react", () => ({
  motion: new Proxy(
    {},
    {
      get: () => (props: { children?: React.ReactNode }) => <div>{props.children}</div>,
    },
  ),
  AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useReducedMotion: () => false,
}));
vi.mock("@/core/services/haptics", () => ({
  HapticService: { impact: vi.fn(), selection: vi.fn() },
}));
vi.mock("@/features/cart/repositories/CartRepository", () => ({
  cartRepository: { addItem: vi.fn(), updateQuantity: vi.fn(), removeItem: vi.fn() },
}));
vi.mock("@/features/stores/state/storeStore", () => ({
  useStoreSelection: (selector?: (s: { activeStore: null }) => unknown) =>
    selector ? selector({ activeStore: null }) : { activeStore: null },
}));

import { BestSellerCard } from "./BestSellerCard";
import type { Product } from "@/features/menu/models";

afterEach(() => {
  document.body.innerHTML = "";
});

function render(ui: React.ReactElement): HTMLElement {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(ui);
  document.body.append(host);
  return host;
}

const product: Product = {
  id: "prod_hero",
  categoryId: "cat_burgers",
  name: "Hero Burger",
  description: "Double patty, cheddar & pickles",
  price: 299,
  veg: true,
  inStock: true,
  imageUrl: "/images/menu/classic-burgers/hero-burger.jpg",
};

describe("BestSellerCard — responsive photo", () => {
  it("serves 384/768 at the rail card's exact 200px slot width", () => {
    const host = render(<BestSellerCard product={product} />);
    const img = host.querySelector("img")!;
    expect(img.getAttribute("src")).toBe(product.imageUrl);
    expect(img.getAttribute("srcset")).toBe(
      "/images/menu/web/classic-burgers-hero-burger-384.webp 384w, " +
        "/images/menu/web/classic-burgers-hero-burger-768.webp 768w",
    );
    expect(img.getAttribute("sizes")).toBe("200px");
    expect(img.getAttribute("loading")).toBe("lazy");
    expect(img.getAttribute("decoding")).toBe("async");
  });

  it("leaves a product photo with no variants on its plain src", () => {
    const host = render(
      <BestSellerCard product={{ ...product, imageUrl: "/images/menu/custom/own-photo.jpg" }} />,
    );
    const img = host.querySelector("img")!;
    expect(img.hasAttribute("srcset")).toBe(false);
    expect(img.hasAttribute("sizes")).toBe(false);
  });
});
