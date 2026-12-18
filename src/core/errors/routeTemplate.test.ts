/**
 * Diagnostics route templating (W12-R1-F5).
 *
 * A digitless 20-char Firestore auto-id contains no digit, so the old
 * digit-based heuristic left it verbatim in error reports. Long base62 tokens
 * are now redacted by length, while static route words and already-templated
 * segments keep their shape.
 */
import { describe, expect, it } from "vitest";
import { templateRoutePath } from "./routeTemplate";

describe("templateRoutePath", () => {
  it("redacts a digitless 20-char Firestore auto-id", () => {
    expect(templateRoutePath("/orders/abcdefghijklmnopqrst/track")).toBe("/orders/:id/track");
  });

  it("leaves an already-templated route unchanged", () => {
    expect(templateRoutePath("/orders/:id/track")).toBe("/orders/:id/track");
  });

  it("leaves static routes unchanged", () => {
    expect(templateRoutePath("/profile/settings")).toBe("/profile/settings");
    expect(templateRoutePath("/privacy")).toBe("/privacy");
    expect(templateRoutePath("/auth/login")).toBe("/auth/login");
  });

  it("redacts numeric, UUID, Mongo and prefixed ids", () => {
    expect(templateRoutePath("/orders/12345")).toBe("/orders/:id");
    expect(templateRoutePath("/orders/123e4567-e89b-12d3-a456-426614174000")).toBe("/orders/:id");
    expect(templateRoutePath("/orders/507f1f77bcf86cd799439011")).toBe("/orders/:id");
    expect(templateRoutePath("/orders/ord_abc123")).toBe("/orders/:id");
    expect(templateRoutePath("/users/u1/orders")).toBe("/users/:id/orders");
  });

  it("drops query strings and hashes", () => {
    expect(templateRoutePath("/orders/abcdefghijklmnopqrst/track?token=secret#x")).toBe(
      "/orders/:id/track",
    );
  });

  it("never throws: empty and non-string inputs yield '/'", () => {
    expect(templateRoutePath("")).toBe("/");
    expect(templateRoutePath(undefined)).toBe("/");
    expect(templateRoutePath(42)).toBe("/");
  });
});
