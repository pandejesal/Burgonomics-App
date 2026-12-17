/** @vitest-environment jsdom */
/**
 * ProductCard is the shared square tile (category shortcuts, home rails). Its
 * grid slot is 2-up on phones and 3-up from 768px, so the candidates are
 * 384/768 and `sizes` must say so — a `sizes` of 100vw would silently keep
 * selecting the 768px WebP on a 360px phone.
 */
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";

import { ProductCard } from "./ProductCard";

afterEach(() => {
  document.body.innerHTML = "";
});

function render(ui: React.ReactElement): HTMLElement {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(ui);
  document.body.append(host);
  return host;
}

const baseProps = {
  id: "prod_hero",
  name: "Hero Burger",
  description: "Double patty, cheddar & pickles",
  price: 299,
};

describe("ProductCard — responsive photo", () => {
  it("offers the 384/768 candidates for a mapped menu photo", () => {
    const host = render(
      <ProductCard {...baseProps} imageUrl="/images/menu/classic-burgers/hero-burger.jpg" />,
    );
    const img = host.querySelector("img")!;
    expect(img.getAttribute("src")).toBe("/images/menu/classic-burgers/hero-burger.jpg");
    expect(img.getAttribute("srcset")).toBe(
      "/images/menu/web/classic-burgers-hero-burger-384.webp 384w, " +
        "/images/menu/web/classic-burgers-hero-burger-768.webp 768w",
    );
    expect(img.getAttribute("sizes")).toBe("(min-width: 768px) 33vw, 50vw");
    expect(img.getAttribute("loading")).toBe("lazy");
    expect(img.getAttribute("decoding")).toBe("async");
  });

  it("keeps an upstream upload on its plain src", () => {
    const host = render(
      <ProductCard
        {...baseProps}
        imageUrl="https://firebasestorage.googleapis.com/v0/b/bucket/o/menu%2Fburger.jpg"
      />,
    );
    const img = host.querySelector("img")!;
    expect(img.hasAttribute("srcset")).toBe(false);
    expect(img.hasAttribute("sizes")).toBe(false);
  });

  it("still renders the skeleton when there is no photo at all", () => {
    const host = render(<ProductCard {...baseProps} />);
    expect(host.querySelector("img")).toBeNull();
  });
});
