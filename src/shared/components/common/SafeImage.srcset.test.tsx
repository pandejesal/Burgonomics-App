/** @vitest-environment jsdom */
/**
 * SafeImage owns the fallback chain, so it also owns the *srcSet* half of it:
 * a variant can 404 (a slot width the script never emitted, a stale deploy)
 * while the original photo is perfectly fine. Losing the photo because an
 * optimisation candidate failed is worse than not optimising at all.
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import { SafeImage } from "./SafeImage";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let host: HTMLDivElement;
let root: Root | null = null;

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  host?.remove();
});

async function mount(ui: React.ReactElement) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(ui));
  return host.querySelector("img")!;
}

describe("SafeImage — responsive candidates", () => {
  const src = "/images/menu/classic-burgers/hero-burger.jpg";
  const srcSet =
    "/images/menu/web/classic-burgers-hero-burger-96.webp 96w, " +
    "/images/menu/web/classic-burgers-hero-burger-192.webp 192w";

  it("forwards srcSet and sizes and decodes off the main thread by default", async () => {
    const img = await mount(<SafeImage src={src} srcSet={srcSet} sizes="96px" alt="Hero" />);
    expect(img.getAttribute("src")).toBe(src);
    expect(img.getAttribute("srcset")).toBe(srcSet);
    expect(img.getAttribute("sizes")).toBe("96px");
    expect(img.getAttribute("decoding")).toBe("async");
    expect(img.getAttribute("alt")).toBe("Hero");
  });

  it("does not advertise sizes when there is no srcSet to choose from", async () => {
    const img = await mount(<SafeImage src={src} sizes="96px" alt="Hero" />);
    expect(img.hasAttribute("srcset")).toBe(false);
    expect(img.hasAttribute("sizes")).toBe(false);
  });

  it("drops srcSet on a candidate failure and keeps the original photo", async () => {
    const img = await mount(<SafeImage src={src} srcSet={srcSet} sizes="96px" alt="Hero" />);
    await act(async () => {
      img.dispatchEvent(new Event("error"));
    });

    const after = host.querySelector("img")!;
    expect(after.hasAttribute("srcset")).toBe(false);
    expect(after.getAttribute("src")).toBe(src);
  });

  it("then falls back to fallbackSrc, and only then to the bundled placeholder", async () => {
    const fallbackSrc = "/images/menu/web/onion-rings.webp";
    const img = await mount(
      <SafeImage src={src} fallbackSrc={fallbackSrc} srcSet={srcSet} sizes="96px" alt="Hero" />,
    );

    await act(async () => {
      img.dispatchEvent(new Event("error"));
    });
    expect(host.querySelector("img")!.getAttribute("src")).toBe(src);

    await act(async () => {
      host.querySelector("img")!.dispatchEvent(new Event("error"));
    });
    expect(host.querySelector("img")!.getAttribute("src")).toBe(fallbackSrc);

    await act(async () => {
      host.querySelector("img")!.dispatchEvent(new Event("error"));
    });
    expect(host.querySelector("img")!.getAttribute("src")).toMatch(/^data:image\/svg\+xml/);
  });

  it("restores the candidates when the src changes", async () => {
    await mount(<SafeImage src={src} srcSet={srcSet} sizes="96px" alt="Hero" />);
    await act(async () => {
      host.querySelector("img")!.dispatchEvent(new Event("error"));
    });
    expect(host.querySelector("img")!.hasAttribute("srcset")).toBe(false);

    const next = "/images/menu/web/onion-rings.webp";
    await act(async () =>
      root!.render(<SafeImage src={next} srcSet={`${next} 96w`} sizes="96px" alt="Onion rings" />),
    );
    expect(host.querySelector("img")!.getAttribute("src")).toBe(next);
    expect(host.querySelector("img")!.getAttribute("srcset")).toBe(`${next} 96w`);
  });

  it("falls back from a blocked external CloudFront URL to curated fallbackSrc instead of SVG placeholder", async () => {
    const cloudfrontUrl = "https://d3example.cloudfront.net/petpooja/blocked.jpg";
    const curatedFallback = "/images/menu/classic-burgers/hero-burger.jpg";
    const img = await mount(
      <SafeImage src={cloudfrontUrl} fallbackSrc={curatedFallback} alt="Great Indian Burger" />,
    );
    expect(img.getAttribute("src")).toBe(cloudfrontUrl);

    await act(async () => {
      img.dispatchEvent(new Event("error"));
    });
    expect(host.querySelector("img")!.getAttribute("src")).toBe(curatedFallback);
    expect(host.querySelector("img")!.getAttribute("src")).not.toMatch(/^data:image\/svg\+xml/);
  });
});
