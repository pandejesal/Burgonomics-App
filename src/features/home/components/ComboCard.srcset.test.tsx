/** @vitest-environment jsdom */
/**
 * The combo rail card is a fixed 264px column with a 4:3 photo. It used to
 * download the 900-1200px JPEG for that slot; the card now asks the browser for
 * the 384px (1x) or 768px (retina) WebP instead, and only claims candidates for
 * photos the generator actually owns.
 */
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tanstack/react-router", () => ({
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

import { ComboCard } from "./ComboCard";
import type { Combo } from "@/features/home/models";

afterEach(() => {
  document.body.innerHTML = "";
});

function render(ui: React.ReactElement): HTMLElement {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(ui);
  document.body.append(host);
  return host;
}

const combo: Combo = {
  id: "prd_combo",
  productId: "prd_combo",
  name: "Any Big Bang Burger Meal",
  description: "Burger, fries and a drink",
  price: 449,
  originalPrice: 549,
  imageUrl: "/images/menu/combos/big-bang-meal.jpg",
  fallbackImageUrl: "/images/menu/Hero burgr.jpg",
  visual: "",
  gradient: "",
};

describe("ComboCard — responsive photo", () => {
  it("serves 384/768 at the card's exact 264px slot width", () => {
    const host = render(<ComboCard combo={combo} />);
    const img = host.querySelector("img")!;
    expect(img.getAttribute("src")).toBe(combo.imageUrl);
    expect(img.getAttribute("srcset")).toBe(
      "/images/menu/web/combos-big-bang-meal-384.webp 384w, " +
        "/images/menu/web/combos-big-bang-meal-768.webp 768w",
    );
    expect(img.getAttribute("sizes")).toBe("264px");
    expect(img.getAttribute("loading")).toBe("lazy");
    expect(img.getAttribute("decoding")).toBe("async");
  });

  it("keeps the plain src when the photo has no generated variants", () => {
    // An admin upload / upstream URL was never through the generator.
    const host = render(
      <ComboCard
        combo={{
          ...combo,
          imageUrl: "https://firebasestorage.googleapis.com/v0/b/bucket/o/combo.jpg",
        }}
      />,
    );
    const img = host.querySelector("img")!;
    expect(img.getAttribute("src")).toBe(
      "https://firebasestorage.googleapis.com/v0/b/bucket/o/combo.jpg",
    );
    expect(img.hasAttribute("srcset")).toBe(false);
    expect(img.hasAttribute("sizes")).toBe(false);
  });
});
