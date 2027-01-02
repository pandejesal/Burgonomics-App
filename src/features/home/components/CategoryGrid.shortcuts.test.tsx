/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MenuCategory } from "@/features/menu/services/menuService";

const effects = vi.hoisted(() => ({
  navigate: vi.fn(),
  selection: vi.fn(),
  menuStoreRead: vi.fn(),
  setActiveCategory: vi.fn(),
}));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => effects.navigate }));
vi.mock("@/core/services/haptics", () => ({
  HapticService: { selection: effects.selection },
}));
vi.mock("@/features/menu/state/menuStore", () => ({
  useMenuStore: (selector: (state: { setActiveCategory: (id: string) => void }) => unknown) => {
    effects.menuStoreRead();
    return selector({ setActiveCategory: effects.setActiveCategory });
  },
}));

import { CategoryGrid } from "./CategoryGrid";
import { menuImageVariantBase } from "@/features/menu/services/menuImageMap";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const category = (id: string, name: string, order = 1): MenuCategory => ({
  id,
  name,
  order,
  itemCount: 17,
});
const categories: MenuCategory[] = [
  category("pp-combos", "Combos"),
  category("pp-burger-first", "UFO Burgers", 20),
  category("pp-drink-first", "Cold Coffee", 15),
  category("pp-burger-second", "Classic Burgers", 1),
  category("pp-drink-second", "Shakes", 2),
  category("pp-sides", "Sides"),
  category("pp-pizza", "Pizza"),
];

let root: Root | null = null;
let host: HTMLDivElement | null = null;

async function mount(loadedCategories = categories) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<CategoryGrid categories={loadedCategories} />));
}

function shortcut(label: string): HTMLButtonElement {
  const button = host?.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  if (!button) throw new Error(`Missing shortcut: ${label}`);
  return button;
}

afterEach(async () => {
  const mountedRoot = root;
  if (mountedRoot) await act(async () => mountedRoot.unmount());
  root = null;
  host?.remove();
  host = null;
  vi.clearAllMocks();
});

describe("Home's available photographed menu shortcuts", () => {
  it("renders the four available photographed labels, not empty primary cards or unverified counts", async () => {
    await mount();
    expect(
      Array.from(host!.querySelectorAll("span.type-subheading"), (label) => label.textContent),
    ).toEqual(["Burgers", "Meals", "Sides", "Shakes & Drinks"]);
    expect(host!.querySelectorAll("button")).toHaveLength(4);
    expect(host!.textContent).not.toMatch(/Combos|Pizza|UFO Burgers|Cold Coffee|17 items/);
    for (const button of host!.querySelectorAll("button")) {
      expect(button.classList.contains("min-h-11")).toBe(true);
      expect(button.classList.contains("focus-visible:outline-ring")).toBe(true);
      // Squares are preferred; enlarged text can grow the row without clipping.
      // Labels stay outside the transforming photo during a photo swap.
      expect(button.classList.contains("before:aspect-square")).toBe(true);
      expect(button.classList.contains("grid-cols-1")).toBe(true);
      expect(button.classList.contains("aspect-square")).toBe(false);
    }
    const burgers = shortcut("Burgers");
    burgers.focus();
    expect(document.activeElement).toBe(burgers);
  });

  it("navigates grouped shortcuts to ALL member category ids and single-member shortcuts to their single id, without touching menuStore", async () => {
    await mount();
    for (const [label, id] of [
      ["Burgers", ["pp-burger-first", "pp-burger-second"].join(",")],
      ["Meals", "pp-combos"],
      ["Sides", "pp-sides"],
      ["Shakes & Drinks", ["pp-drink-first", "pp-drink-second"].join(",")],
    ]) {
      await act(async () => shortcut(label).click());
      expect(effects.navigate).toHaveBeenLastCalledWith({
        to: "/menu",
        search: { category: id },
      });
    }
    expect(effects.navigate).toHaveBeenCalledTimes(4);
    expect(effects.setActiveCategory).not.toHaveBeenCalled();
    expect(effects.menuStoreRead).not.toHaveBeenCalled();
  });

  it("includes ufo-burgers in Burgers and cold-coffee/coolers in Shakes & Drinks using HL Road ids", async () => {
    await mount([
      category("ufo-burgers", "UFO Burgers", 1),
      category("classic-burgers", "Classic Burgers", 2),
      category("cold-coffee", "Cold Coffee", 3),
      category("coolers", "Coolers", 4),
      category("shakes", "Shakes", 5),
    ]);
    await act(async () => shortcut("Burgers").click());
    const burgersParam = (
      effects.navigate.mock.calls.at(-1)?.[0] as { search: { category: string } }
    ).search.category.split(",");
    expect(burgersParam).toContain("ufo-burgers");
    expect(burgersParam).toContain("classic-burgers");

    await act(async () => shortcut("Shakes & Drinks").click());
    const drinksParam = (
      effects.navigate.mock.calls.at(-1)?.[0] as { search: { category: string } }
    ).search.category.split(",");
    expect(drinksParam).toEqual(expect.arrayContaining(["shakes", "coolers", "cold-coffee"]));
    expect(drinksParam).toHaveLength(3);
  });

  it("hides unlisted Wraps rather than showing an empty primary card or substituting burger art", async () => {
    await mount();
    expect(host!.querySelector('[aria-label="Wraps"]')).toBeNull();
    expect(host!.textContent).not.toContain("Not listed for this store");
    expect(effects.navigate).not.toHaveBeenCalled();
    expect(effects.selection).not.toHaveBeenCalled();
  });

  it("uses the verified group photos and neutral text after any image fails", async () => {
    await mount();
    expect(shortcut("Burgers").querySelector("img")?.getAttribute("src")).toBe(
      "/images/menu/classic-burgers/hero-burger.jpg",
    );
    expect(shortcut("Meals").querySelector("img")?.getAttribute("src")).toBe(
      "/images/menu/combos/big-bang-meal.jpg",
    );
    expect(shortcut("Sides").querySelector("img")?.getAttribute("src")).toBe(
      "/images/menu/fries/salted-fries.jpg",
    );
    expect(shortcut("Shakes & Drinks").querySelector("img")?.getAttribute("src")).toBe(
      "/images/menu/thick-shakes/oreo-shake.jpg",
    );

    // A failing candidate costs the candidates, not the photo: the tile retries
    // its plain src once before it declares the photo unavailable.
    await act(async () => {
      for (const image of host!.querySelectorAll("img")) image.dispatchEvent(new Event("error"));
    });
    expect(host!.querySelectorAll("img")).toHaveLength(8);
    for (const image of host!.querySelectorAll("img")) {
      expect(image.hasAttribute("srcset")).toBe(false);
      expect(image.hasAttribute("sizes")).toBe(false);
    }

    await act(async () => {
      for (const image of host!.querySelectorAll("img")) image.dispatchEvent(new Event("error"));
    });
    expect(host!.querySelector("img, svg")).toBeNull();
    // Photo tiles that failed say so; the unavailable category never had a photo.
    for (const label of ["Burgers", "Meals", "Sides", "Shakes & Drinks"]) {
      expect(shortcut(label).textContent).toContain("Photo unavailable");
    }
    expect(host!.querySelector('[aria-label="Wraps"]')).toBeNull();
  });

  it("serves 384/768 WebP candidates at the real square tile width", async () => {
    await mount();
    // Two faces per photographed tile (the flip pair), each carries its own
    // candidate set. 96px row thumbnails would be wrong for a ~240px tile.
    expect(host!.querySelectorAll("img")).toHaveLength(8);
    for (const image of host!.querySelectorAll("img")) {
      const src = image.getAttribute("src") ?? "";
      const srcSet = image.getAttribute("srcset") ?? "";
      // Folder-relative stem, exactly as the generator names the file:
      // `/images/menu/fries/salted-fries.jpg` → `fries-salted-fries`.
      const stem = menuImageVariantBase(src.replace("/images/menu/", ""));
      expect(srcSet).toBe(
        `/images/menu/web/${stem}-384.webp 384w, /images/menu/web/${stem}-768.webp 768w`,
      );
      expect(image.getAttribute("sizes")).toBe("(min-width: 560px) 240px, 50vw");
      expect(image.getAttribute("loading")).toBe("lazy");
      expect(image.getAttribute("decoding")).toBe("async");
    }
  });

  it("does not turn a loaded Wraps name into a primary tile without a verified photograph", async () => {
    await mount([
      ...categories,
      {
        ...category("pp-loaded-wraps", "Wraps"),
        imageUrl: "/images/menu/classic-burgers/hero-burger.jpg",
      },
    ]);
    expect(host!.querySelector('[aria-label="Wraps"]')).toBeNull();
    expect(effects.navigate).not.toHaveBeenCalled();
  });

  it("hides the primary grid when only unrelated categories are loaded", async () => {
    await mount([category("pp-pasta", "Pasta"), category("pp-pizza", "Pizza")]);
    expect(host!.querySelectorAll("button")).toHaveLength(0);
    expect(host!.querySelector("img")).toBeNull();
    expect(effects.navigate).not.toHaveBeenCalled();
  });

  it("does not fabricate a shortcut grid on empty data", async () => {
    await mount([]);
    expect(host!.innerHTML).toBe("");
  });
});
