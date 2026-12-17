/** @vitest-environment jsdom */
/**
 * The promo carousel is the widest photo surface on Home: a 2:1 poster up to
 * ~490px inside the 520px column. Before variants it downloaded the 1200px
 * banner JPEG on every visit. These tests hold the 384/768 candidate set and
 * the `sizes` that stops the browser assuming 100vw, and pin the fallback: a
 * banner whose image is not a repo file (any non-`/images/menu/` URL) keeps its
 * plain `src` and claims no candidates.
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
}));
vi.mock("@/core/services/haptics", () => ({
  HapticService: { selection: vi.fn(), impact: vi.fn() },
}));

import { BannerCarousel } from "./BannerCarousel";
import type { Banner } from "../models";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// No timers, no motion: the photo attributes are the only subject here.
Object.defineProperty(window, "matchMedia", {
  configurable: true,
  value: vi.fn((query: string) => ({
    matches: query.includes("prefers-reduced-motion"),
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })),
});

let root: Root | null = null;
let host: HTMLDivElement | null = null;

async function mount(banners: Banner[]) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<BannerCarousel banners={banners} />));
}

const poster = (index: number) =>
  host!.querySelectorAll<HTMLImageElement>('[aria-roledescription="slide"] img')[index];

const banner = (overrides: Partial<Banner> = {}): Banner => ({
  id: "b1",
  title: "Big Bang Meal",
  subtitle: "Two burgers, one price",
  ctaLabel: "Order Now",
  ctaHref: "/offers/big-bang",
  gradient: "bg-gradient-to-br from-[#B2452B] to-[#E06637] text-white",
  visual: "burger",
  imageUrl: "/images/menu/banners/hero-burger-banner.jpg",
  ...overrides,
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  host?.remove();
  host = null;
  vi.clearAllMocks();
});

describe("BannerCarousel — responsive posters", () => {
  it("serves 384/768 WebP candidates at the slide's real width", async () => {
    await mount([banner()]);
    const img = poster(0);

    expect(img.getAttribute("src")).toBe("/images/menu/banners/hero-burger-banner.jpg");
    expect(img.getAttribute("srcset")).toBe(
      "/images/menu/web/banners-hero-burger-banner-384.webp 384w, " +
        "/images/menu/web/banners-hero-burger-banner-768.webp 768w",
    );
    expect(img.getAttribute("sizes")).toBe("(min-width: 560px) 490px, 100vw");
    expect(img.getAttribute("decoding")).toBe("async");
  });

  it("keeps the first poster eager and the rest lazy once candidates are set", async () => {
    await mount([
      banner({ id: "b1" }),
      banner({ id: "b2", imageUrl: "/images/menu/banners/myob-banner.jpg" }),
    ]);

    expect(poster(0).getAttribute("loading")).toBe("eager");
    expect(poster(0).getAttribute("fetchpriority")).toBe("high");
    expect(poster(1).getAttribute("loading")).toBe("lazy");
    expect(poster(1).getAttribute("srcset")).toBe(
      "/images/menu/web/banners-myob-banner-384.webp 384w, " +
        "/images/menu/web/banners-myob-banner-768.webp 768w",
    );
  });

  it("leaves a banner whose photo the generator never produced on its plain src", async () => {
    await mount([
      banner({ imageUrl: "https://firebasestorage.googleapis.com/v0/b/bucket/o/promo.jpg" }),
    ]);
    const img = poster(0);

    expect(img.getAttribute("src")).toBe(
      "https://firebasestorage.googleapis.com/v0/b/bucket/o/promo.jpg",
    );
    expect(img.hasAttribute("srcset")).toBe(false);
    expect(img.hasAttribute("sizes")).toBe(false);
  });

  it("drops the candidates on one failed candidate and keeps the poster", async () => {
    await mount([banner()]);
    await act(async () => {
      poster(0).dispatchEvent(new Event("error"));
    });

    const img = poster(0);
    expect(img.hasAttribute("srcset")).toBe(false);
    expect(img.hasAttribute("sizes")).toBe(false);
    expect(img.getAttribute("src")).toBe("/images/menu/banners/hero-burger-banner.jpg");
  });
});
