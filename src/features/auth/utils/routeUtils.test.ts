import { describe, expect, it } from "vitest";
import { sanitizeRedirectUrl } from "./routeUtils";

/**
 * Open-redirect hardening: the sanitizer is the single gate between a
 * user-supplied `?redirect=`/`returnTo` and app navigation, so anything a
 * browser/router/proxy could reinterpret as external must fall back.
 */
describe("sanitizeRedirectUrl", () => {
  it("keeps legitimate in-app paths with query and hash", () => {
    expect(sanitizeRedirectUrl("/checkout")).toBe("/checkout");
    expect(sanitizeRedirectUrl("/orders/order_1/track")).toBe("/orders/order_1/track");
    expect(sanitizeRedirectUrl("/support?ticketId=tkt_1")).toBe("/support?ticketId=tkt_1");
    expect(sanitizeRedirectUrl("/offers#top")).toBe("/offers#top");
    expect(sanitizeRedirectUrl("/search?q=hello%20world")).toBe("/search?q=hello%20world");
    expect(sanitizeRedirectUrl("/")).toBe("/");
  });

  it("rejects external and protocol-relative targets", () => {
    for (const hostile of [
      "//evil.com/phish",
      "///evil.com/phish",
      "https://evil.com/phish",
      "http:evil.com",
      "javascript:alert(1)",
      "data:text/html,hi",
      "\\\\evil.com\\phish",
    ]) {
      expect(sanitizeRedirectUrl(hostile), hostile).toBe("/home");
    }
  });

  it("rejects whitespace, control characters, and backslashes anywhere", () => {
    for (const hostile of [
      "/checkout ",
      " /checkout",
      "/check out",
      "/checkout\t",
      "/checkout\n/evil",
      "/\x00/checkout",
      "/\\evil.com",
      "/checkout\\..\\evil",
    ]) {
      expect(sanitizeRedirectUrl(hostile), JSON.stringify(hostile)).toBe("/home");
    }
  });

  it("rejects encoded separators and encoded protocol-relative forms", () => {
    for (const hostile of [
      "/%2fevil.com",
      "/%2Fevil.com",
      "/%5cevil.com",
      "/orders%2f..%2fadmin",
      "%2f%2fevil.com",
      "/%252fevil.com",
    ]) {
      expect(sanitizeRedirectUrl(hostile), hostile).toBe("/home");
    }
  });

  it("rejects dot segments, raw and encoded", () => {
    for (const hostile of [
      "/../admin",
      "/orders/../admin",
      "/./admin",
      "/%2e%2e/admin",
      "/orders/%2e%2e/admin",
      "/%2e/admin",
    ]) {
      expect(sanitizeRedirectUrl(hostile), hostile).toBe("/home");
    }
    // A filename-like segment that merely CONTAINS dots is not a dot segment.
    expect(sanitizeRedirectUrl("/assets/v1.2/menu")).toBe("/assets/v1.2/menu");
  });

  it("rejects malformed percent-encoding instead of passing it through", () => {
    expect(sanitizeRedirectUrl("/orders/%zz")).toBe("/home");
    expect(sanitizeRedirectUrl("/orders/%")).toBe("/home");
  });

  it("rejects auth self-redirect loops", () => {
    for (const hostile of [
      "/auth/login",
      "/auth/login/",
      "/auth/login?redirect=/checkout",
      "/auth/otp",
      "/auth/otp?redirect=/home",
      "/auth/login/nested",
    ]) {
      expect(sanitizeRedirectUrl(hostile), hostile).toBe("/home");
    }
  });

  it("falls back for missing/non-string input and honours a safe custom fallback", () => {
    expect(sanitizeRedirectUrl(undefined)).toBe("/home");
    expect(sanitizeRedirectUrl(null)).toBe("/home");
    expect(sanitizeRedirectUrl("")).toBe("/home");
    expect(sanitizeRedirectUrl("//evil.com", "/checkout")).toBe("/checkout");
    // The empty fallback is the boot deep-link "no navigation" sentinel.
    expect(sanitizeRedirectUrl("//evil.com", "")).toBe("");
    // A hostile fallback must not become the escape hatch.
    expect(sanitizeRedirectUrl("//evil.com", "//also-evil.com")).toBe("/home");
    expect(sanitizeRedirectUrl("//evil.com", "/profile/notifications")).toBe(
      "/profile/notifications",
    );
  });
});
