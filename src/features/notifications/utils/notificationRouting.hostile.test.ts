/**
 * Direct hostile-input tests for `parseStoredNotificationTarget`: the stored
 * deeplink comes from a Firestore document the client must not trust, so
 * anything a URL parser could reinterpret (protocol-relative, backslash,
 * whitespace/control, encoded separators, dot segments) or anything outside
 * the small structured allowlist must parse to null — never to a raw `to`.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/features/notifications/state/notificationsStore", () => ({
  normalizeNotificationCategory: (value: unknown) => {
    if (value === "orderUpdates" || value === "order") return "order";
    if (value === "supportReplies" || value === "support") return "support";
    if (value === "offers" || value === "offer") return "offer";
    return "general";
  },
}));

import { parseStoredNotificationTarget } from "./notificationRouting";

describe("parseStoredNotificationTarget — legitimate targets", () => {
  it("parses a support deeplink into structured search params", () => {
    expect(parseStoredNotificationTarget("/support?ticketId=tkt_1")).toEqual({
      to: "/support",
      search: { ticketId: "tkt_1" },
    });
  });

  it("parses an order-tracking deeplink into route params", () => {
    expect(parseStoredNotificationTarget("/orders/order_123/track")).toEqual({
      to: "/orders/$orderId/track",
      params: { orderId: "order_123" },
    });
  });

  it("parses the notification centre, offers, and home", () => {
    expect(parseStoredNotificationTarget("/profile/notifications")).toEqual({
      to: "/profile/notifications",
    });
    expect(parseStoredNotificationTarget("/offers")).toEqual({ to: "/offers" });
    expect(parseStoredNotificationTarget("/home")).toEqual({ to: "/home" });
  });
});

describe("parseStoredNotificationTarget — hostile stored strings", () => {
  it("rejects external and protocol-relative targets", () => {
    for (const hostile of [
      "//evil.com/phish",
      "///evil.com/phish",
      "https://evil.com/support?ticketId=tkt_1",
      "http:evil.com",
      "javascript:alert(1)",
      "support?ticketId=tkt_1",
      "",
    ]) {
      expect(parseStoredNotificationTarget(hostile), hostile).toBeNull();
    }
  });

  it("rejects whitespace, control characters, and backslashes anywhere", () => {
    for (const hostile of [
      "/support ?ticketId=tkt_1",
      "/support\t?ticketId=tkt_1",
      "/support?ticketId=tkt_1\n/evil",
      "/\x00/support?ticketId=tkt_1",
      "/\\evil.com/phish",
      "/support\\..\\admin",
    ]) {
      expect(parseStoredNotificationTarget(hostile), JSON.stringify(hostile)).toBeNull();
    }
  });

  it("rejects encoded separators in the path, raw and double-encoded", () => {
    for (const hostile of [
      "/orders/order%2f1/track",
      "/orders/order%2F1/track",
      "/%5cevil.com/phish",
      "/orders/%252f/track",
      "/support%2f..%2fadmin?ticketId=tkt_1",
    ]) {
      expect(parseStoredNotificationTarget(hostile), hostile).toBeNull();
    }
  });

  it("rejects dot segments, raw and encoded", () => {
    for (const hostile of [
      "/orders/%2e%2e/track",
      "/orders/%2e/track",
      "/orders/../track",
      "/./support?ticketId=tkt_1",
      "/support/%2e%2e/admin?ticketId=tkt_1",
    ]) {
      expect(parseStoredNotificationTarget(hostile), hostile).toBeNull();
    }
  });

  it("rejects unsafe or missing ids and unknown paths", () => {
    for (const hostile of [
      "/support",
      "/support?ticketId=",
      "/support?ticketId=../evil",
      "/support?ticketId=tkt%2f1",
      "/support?ticketId=tkt 1",
      "/orders/../track",
      "/orders/order_1/track/extra",
      "/orders/order 1/track",
      "/auth/login",
      "/auth/otp",
      "/checkout",
      "/admin",
    ]) {
      expect(parseStoredNotificationTarget(hostile), hostile).toBeNull();
    }
  });

  it("rejects non-string runtime values", () => {
    for (const hostile of [undefined, null, 42, {}] as unknown[]) {
      expect(parseStoredNotificationTarget(hostile as string)).toBeNull();
    }
  });
});
