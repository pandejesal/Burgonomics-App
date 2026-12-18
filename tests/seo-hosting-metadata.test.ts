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
import { existsSync, readFileSync, readdirSync } from "node:fs";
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

  // W9-R2-F5: the app is one static shell. /menu, /offers, /stores and /support
  // were listed but have no document of their own — hosting answers each with
  // the same index.html, which canonicalises to /. Advertising them told Google
  // four duplicate URLs exist. A sitemap entry is now only valid when the path
  // is a document the deploy actually serves: the root shell, or a pre-rendered
  // page committed under public/.
  const servedDocument = (pathname: string) =>
    pathname === "/"
      ? resolve(ROOT, "index.html")
      : resolve(ROOT, "public", pathname.replace(/^\//, ""), "index.html");

  it("sitemap.xml lists only paths that ship their own document", () => {
    const paths = Array.from(
      sitemap.matchAll(/<loc>([^<]+)<\/loc>/g),
      ([, loc]) => new URL(loc).pathname,
    );
    for (const pathname of paths) {
      expect(existsSync(servedDocument(pathname)), `${pathname} has no served document`).toBe(true);
    }
    // The shell is listed exactly once, and it is the canonical URL.
    expect(paths.filter((pathname) => pathname === "/")).toHaveLength(1);
    expect(paths[0]).toBe("/");
  });

  it("sitemap.xml never lists a client-rendered SPA route", () => {
    const paths = Array.from(
      sitemap.matchAll(/<loc>([^<]+)<\/loc>/g),
      ([, loc]) => new URL(loc).pathname,
    );
    for (const route of ["/menu", "/offers", "/stores", "/support"]) {
      expect(paths, `${route} is a client route whose shell canonicalises to /`).not.toContain(
        route,
      );
    }
  });

  it("sitemap.xml covers every committed legal document", () => {
    const paths = Array.from(
      sitemap.matchAll(/<loc>([^<]+)<\/loc>/g),
      ([, loc]) => new URL(loc).pathname,
    );
    const legalRoot = resolve(ROOT, "public/legal");
    const committed = readdirSync(legalRoot, { withFileTypes: true })
      .filter(
        (entry) => entry.isDirectory() && existsSync(resolve(legalRoot, entry.name, "index.html")),
      )
      .map((entry) => `/legal/${entry.name}/`)
      .sort();
    expect(committed.length).toBeGreaterThan(0);
    expect([...paths].sort()).toEqual(["/", "/legal/", ...committed].sort());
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
