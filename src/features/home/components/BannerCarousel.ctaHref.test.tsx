/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const router = vi.hoisted(() => ({ navigate: vi.fn() }));

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => router.navigate,
}));
vi.mock("@/core/services/haptics", () => ({
  HapticService: { selection: vi.fn(), impact: vi.fn() },
}));

import { BannerCarousel } from "./BannerCarousel";
import { safeBannerCtaHref } from "./bannerCta";
import type { Banner } from "../models";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const banner = (ctaHref: string): Banner => ({
  id: "b1",
  title: "Promo",
  subtitle: "Offer details",
  ctaLabel: "Order Now",
  ctaHref,
  gradient: "bg-gradient-to-br from-[#B2452B] to-[#E06637] text-white",
  visual: "burger",
});

let root: Root | null = null;
let host: HTMLDivElement | null = null;

const mount = async (ui: React.ReactElement) => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(ui));
};

const findLink = () => host!.querySelector<HTMLAnchorElement>("a[href]")!;

const click = async (el: HTMLElement) => {
  const event = new MouseEvent("click", {
    bubbles: true,
    cancelable: true,
    button: 0,
    detail: 1,
  });
  await act(async () => {
    el.dispatchEvent(event);
  });
  return event;
};

afterEach(async () => {
  const mountedRoot = root;
  if (mountedRoot) await act(async () => mountedRoot.unmount());
  root = null;
  host = null;
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("BannerCarousel CTA href safety", () => {
  it.each([
    "javascript:alert(1)",
    "https://evil.example/phish",
    "//evil.example",
    "data:text/html,<script>alert(1)</script>",
    "/menu/%2f..%2f..%2fevil",
    "/menu/../evil",
    "/auth/login",
    "/\\evil.example",
    "/checkout",
    "",
  ])("falls back to /menu for unsafe or out-of-scope %j", async (raw) => {
    await mount(<BannerCarousel banners={[banner(raw)]} />);
    const link = findLink();
    expect(link.getAttribute("href")).toBe("/menu");
    const event = await click(link);
    expect(event.defaultPrevented).toBe(true);
    expect(router.navigate).toHaveBeenCalledTimes(1);
    expect(router.navigate).toHaveBeenCalledWith({ to: "/menu" });
  });

  it.each([
    "/menu",
    "/menu/",
    "/menu/category/burgers",
    "/offers/big-bang",
    "/offers/peri-peri?promo=1",
  ])("preserves valid in-app promo target %j", async (raw) => {
    await mount(<BannerCarousel banners={[banner(raw)]} />);
    const link = findLink();
    expect(link.getAttribute("href")).toBe(raw);
    await click(link);
    expect(router.navigate).toHaveBeenCalledWith({ to: raw });
  });

  it("safeBannerCtaHref rejects protocol-relative and encoded traversal forms", () => {
    expect(safeBannerCtaHref("//evil.example")).toBe("/menu");
    expect(safeBannerCtaHref("/offers/%2e%2e/menu")).toBe("/menu");
    expect(safeBannerCtaHref("/menu/")).toBe("/menu/");
    expect(safeBannerCtaHref("/offers/big-bang")).toBe("/offers/big-bang");
  });
});
