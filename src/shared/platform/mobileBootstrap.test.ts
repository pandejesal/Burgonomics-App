import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { APP_LINK_HOSTS, APP_ROUTE_HOSTS, resolveAppUrl } from "./mobileBootstrap";

/**
 * Regression for native deep links: a custom-scheme URL puts the first route
 * segment in `url.host` (`burgonomics://orders/<id>`), so reading only
 * `url.pathname` routed to `/<id>` and dropped host-only links such as
 * `burgonomics://menu`. Universal links keep pathname routing.
 *
 * The host is NOT a free-form namespace: `burgonomics://evil.com/x` used to be
 * accepted verbatim and pushed into the router as the in-app path `/evil.com/x`.
 * Only a real top-level segment of this app may be addressed, and that list is
 * derived from `src/routes` and re-derived here from the directory itself, so a
 * new route file cannot silently fall out of the accepted set (or sneak in).
 */
const ROUTES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../routes");

/** Top-level segments declared by the route files, excluding the root layout. */
function derivedRouteHosts(): string[] {
  const segments = readdirSync(ROUTES_DIR)
    .filter((name) => /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name))
    .map((name) => name.replace(/\.tsx?$/, "").split(".")[0])
    .filter((segment) => segment !== "__root" && segment !== "index");
  return [...new Set(segments)].sort();
}

describe("resolveAppUrl", () => {
  it.each([
    ["burgonomics://orders/123", "/orders/123"],
    ["burgonomics://orders/ord_1/track", "/orders/ord_1/track"],
    ["burgonomics://menu", "/menu"],
    ["burgonomics://orders/ord_1?x=1#frag", "/orders/ord_1?x=1#frag"],
    ["burgonomics:///orders/ord_1", "/orders/ord_1"],
    ["https://burgonomics.web.app/orders/ord_1", "/orders/ord_1"],
    ["https://BURGONOMICS.WEB.APP/menu?tab=all", "/menu?tab=all"],
    ["https://burgonomics.web.app/offers", "/offers"],
  ])("maps %s to %s", (input, expected) => {
    expect(resolveAppUrl(input)).toBe(expected);
  });

  it.each([
    "https://evil.example/orders",
    "https://burgonomics.com.evil.example/orders",
    "https://checkout.razorpay.com/pay",
    "https://partner.burgonomics.com/kds",
    // The hosts the manifest/entitlements used to declare. Neither serves OUR
    // association files: burgonomics.com rewrites every path to the SPA shell,
    // burgonomics.netlify.app publishes a different package's assetlinks.json.
    // An OS-delivered link from them must never route into this app.
    "https://burgonomics.com/orders/ord_1",
    "https://www.burgonomics.com/menu",
    "https://burgonomics.netlify.app/offers",
    "javascript:alert(1)",
    "not a url",
    "burgonomics://",
    "burgonomics:////evil.com/phish",
  ])("rejects %s", (input) => {
    expect(resolveAppUrl(input)).toBeNull();
  });
});

describe("resolveAppUrl universal-link host allowlist", () => {
  it("accepts exactly the host that serves our association files", () => {
    expect([...APP_LINK_HOSTS]).toEqual(["burgonomics.web.app"]);
    for (const host of APP_LINK_HOSTS) {
      expect(resolveAppUrl(`https://${host}/orders/ord_1`)).toBe("/orders/ord_1");
    }
  });

  // Three layers declare the same link surface: the Android autoVerify hosts,
  // the iOS associated domains and this in-app allowlist. Drift between them is
  // how a host that serves nothing stayed "declared" for months, so the files
  // are read here and compared as sets rather than trusted by comment.
  it("matches the Android manifest and iOS entitlements host sets", () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    const manifest = readFileSync(
      path.join(repoRoot, "android/app/src/main/AndroidManifest.xml"),
      "utf8",
    );
    const androidHosts = [
      ...new Set(
        [...manifest.matchAll(/android:scheme="https"\s+android:host="([^"]+)"/g)].map(
          (match) => match[1],
        ),
      ),
    ].sort();

    const entitlements = readFileSync(path.join(repoRoot, "ios/App/App/App.entitlements"), "utf8");
    const start = entitlements.indexOf("<key>com.apple.developer.associated-domains</key>");
    const block = entitlements.slice(start, entitlements.indexOf("</array>", start));
    const applinks = [...block.matchAll(/<string>applinks:([^<]+)<\/string>/g)]
      .map((match) => match[1])
      .sort();

    expect(androidHosts).toEqual([...APP_LINK_HOSTS].sort());
    expect(applinks).toEqual([...APP_LINK_HOSTS].sort());
  });
});

describe("resolveAppUrl custom-scheme hosts", () => {
  it("accepts only a real top-level route segment as the host", () => {
    // A host that is a domain, not a route, is never an in-app path.
    expect(resolveAppUrl("burgonomics://evil.com/x")).toBeNull();
    // A lookalike of a real route is not that route.
    expect(resolveAppUrl("burgonomics://ordersevil.com/x")).toBeNull();
    expect(resolveAppUrl("burgonomics://checkout.razorpay.com/pay")).toBeNull();
    // A single-label unknown host is not a route either.
    expect(resolveAppUrl("burgonomics://evil/x")).toBeNull();
    expect(resolveAppUrl("burgonomics://evil")).toBeNull();
  });

  it("keeps the empty-host form working (burgonomics:///path)", () => {
    expect(resolveAppUrl("burgonomics:///orders/ord_1")).toBe("/orders/ord_1");
    expect(resolveAppUrl("burgonomics:///menu?tab=all")).toBe("/menu?tab=all");
  });

  it("derives its accepted hosts from src/routes, not from a guess", () => {
    expect([...APP_ROUTE_HOSTS].sort()).toEqual(derivedRouteHosts());
  });

  it.each(derivedRouteHosts())("routes burgonomics://%s/... into the app", (host) => {
    expect(resolveAppUrl(`burgonomics://${host}/probe?q=1`)).toBe(`/${host}/probe?q=1`);
  });
});

describe("resolveAppUrl hardening: traversal and foreign schemes", () => {
  it.each([
    "intent://orders/x#Intent;scheme=burgonomics;end",
    "file:///etc/passwd",
    "data:text/html,<script>alert(1)</script>",
    "upi://pay?pa=evil@bank",
    "ftp://burgonomics.com/orders",
    "tel:+911234567890",
    "content://media/external/images/1",
    "burgonomics:orders/x",
  ])("rejects the foreign scheme %s", (input) => {
    expect(resolveAppUrl(input)).toBeNull();
  });

  it.each([
    "burgonomics://orders/%2e%2e/x",
    "burgonomics://orders/%2E%2E/%2E%2E/evil",
    "burgonomics://orders/..%2f..%2fx",
    "burgonomics://orders/%2f%2fevil.com",
    "burgonomics://orders/%5c..%5cx",
    "burgonomics://orders/%c0%ae/x",
    "burgonomics://orders/%252e%252e/x",
    "burgonomics://orders//..//evil",
    "burgonomics:///..%2f..%2fevil",
    "https://burgonomics.com/%2e%2e/evil",
  ])("keeps encoded traversal %s inside the app or rejects it — never external", (input) => {
    // The WHATWG parser normalises dot segments before the allowlist runs,
    // so these collapse to in-app paths; nothing here may ever become an
    // external navigation target (no scheme, no protocol-relative host).
    const result = resolveAppUrl(input);
    expect(
      result === null || (/^\/(?!\/)/.test(result) && !/^[a-z][a-z0-9+.-]*:/i.test(result)),
    ).toBe(true);
  });

  it("never emits an external URL for hostile custom-scheme input", () => {
    for (const input of [
      "burgonomics://evil/x",
      "burgonomics://evil.com/x",
      "burgonomics://orders/%2e%2e/%2e%2e/..%2fetc",
      "burgonomics:////evil.com/phish",
    ]) {
      const result = resolveAppUrl(input);
      if (result !== null) {
        expect(result).toMatch(/^\/(?!\/)/);
        expect(result).not.toMatch(/^[a-z][a-z0-9+.-]*:/i);
      }
    }
  });
});
