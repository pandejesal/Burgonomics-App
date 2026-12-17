/**
 * Published URLs must name the host that actually serves the app.
 *
 * The marketing domain `burgonomics.com` is not attached to Firebase Hosting
 * (LEGAL-FACTS-NEEDED.md records it as out of scope and unattached), yet the
 * document metadata, sitemap and robots.txt pointed every crawler at it. The
 * deployed production origin is `https://burgonomics.web.app` (hosting target
 * `burgonomics-app` -> site `burgonomics`). A canonical/sitemap URL for a host
 * that does not resolve is worse than no URL: it splits indexing and advertises
 * a dead origin.
 *
 * Frozen here so the metadata cannot drift back to the unattached domain.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();
const LIVE_HOST = "burgonomics.web.app";
const UNATTACHED_HOST = "burgonomics.com";

const read = (relative: string) => readFileSync(resolve(ROOT, relative), "utf8");

/** Absolute URLs the markup points crawlers at. */
function absoluteUrls(text: string): URL[] {
  return Array.from(text.matchAll(/https?:\/\/[^\s"'<>]+/g), ([raw]) => new URL(raw));
}

const indexHtml = read("index.html");
const sitemap = read("public/sitemap.xml");
const robots = read("public/robots.txt");

describe("canonical and social metadata", () => {
  it("canonicalises to the deployed Firebase Hosting origin", () => {
    const canonical = indexHtml.match(/<link\b[^>]*rel="canonical"[^>]*href="([^"]+)"/);
    expect(canonical?.[1]).toBe(`https://${LIVE_HOST}/`);
  });

  it.each([
    ["og:url", /<meta\b[^>]*property="og:url"[^>]*content="([^"]+)"/],
    ["og:image", /<meta\b[^>]*property="og:image"[^>]*content="([^"]+)"/],
    ["twitter:image", /<meta\b[^>]*name="twitter:image"[^>]*content="([^"]+)"/],
  ])("%s is absolute on the deployed hosting origin", (_label, pattern) => {
    const value = indexHtml.match(pattern)?.[1];
    expect(value, "meta tag must be present").toBeTruthy();
    expect(new URL(value!).host).toBe(LIVE_HOST);
  });

  it("og:image points at a logo that ships in public/", () => {
    const image = new URL(
      indexHtml.match(/<meta\b[^>]*property="og:image"[^>]*content="([^"]+)"/)![1],
    );
    expect(existsSync(resolve(ROOT, "public", image.pathname.replace(/^\//, "")))).toBe(true);
  });

  it("never advertises the unattached marketing domain", () => {
    for (const [name, text] of [
      ["index.html", indexHtml],
      ["public/sitemap.xml", sitemap],
      ["public/robots.txt", robots],
    ] as const) {
      for (const url of absoluteUrls(text)) {
        expect(url.hostname, `${name} must not point at ${url.hostname}`).not.toMatch(
          new RegExp(`(^|\\.)${UNATTACHED_HOST.replace(/\./g, "\\.")}$`),
        );
      }
    }
  });
});

describe("crawl directives", () => {
  it("sitemap.xml lists only deployed hosting URLs", () => {
    const locs = Array.from(sitemap.matchAll(/<loc>([^<]+)<\/loc>/g), ([, loc]) => new URL(loc));
    expect(locs.length).toBeGreaterThan(0);
    for (const url of locs) {
      expect(url.hostname).toBe(LIVE_HOST);
      expect(url.protocol).toBe("https:");
    }
  });

  it("robots.txt advertises the sitemap on the deployed hosting origin", () => {
    expect(robots).toContain(`Sitemap: https://${LIVE_HOST}/sitemap.xml`);
  });

  it("still blocks private customer routes", () => {
    for (const path of ["/account", "/cart", "/checkout", "/orders", "/profile", "/auth"]) {
      expect(robots).toContain(`Disallow: ${path}`);
    }
  });
});
