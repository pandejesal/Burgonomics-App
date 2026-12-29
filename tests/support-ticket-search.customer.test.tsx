import { describe, it, expect, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { validateSupportSearch } from "../src/features/support/utils/supportSearch";
import {
  buildPaymentTicketDescription,
  sanitizeSupportMessage,
  SUPPORT_MESSAGE_MAX_LENGTH,
} from "../src/features/support/utils/supportSearch";
import {
  parseNotificationRefSearch,
  resolveInboxNavigation,
} from "../src/features/notifications/utils/notificationRouting";
vi.mock("@tanstack/react-router", () => ({
  useLocation: () => ({ pathname: "/support", search: {}, searchStr: "" }),
  Link: ({
    to,
    search,
    children,
  }: {
    to: string;
    search?: { redirect?: string };
    children: React.ReactNode;
  }) => (
    <a href={search?.redirect ? `${to}?redirect=${encodeURIComponent(search.redirect)}` : to}>
      {children}
    </a>
  ),
}));
import { TicketListAccordion } from "../src/features/support/components/TicketListAccordion";
import type { CustomerTicket } from "../src/features/support/hooks/useCustomerTickets";

/**
 * C-05 — `ticketId` search param + `initialOpenId`, and `?ref=` parsing that
 * survives the signed-out redirect (the router keeps the validated search).
 */
const ticket: CustomerTicket = {
  id: "tkt_123",
  ticketNumber: "TKT-123",
  category: "LATE_DELIVERY",
  categoryLabel: "Delayed Delivery",
  description: "Arrived late",
  photos: [],
  status: "OPEN",
  priority: "normal",
  escalationLevel: 1,
  createdAt: "2026-10-01T10:00:00.000Z",
};

describe("C-05 support ticket search", () => {
  it("accepts a push ticketId and keeps the existing search params", () => {
    expect(
      validateSupportSearch({
        ticketId: "tkt_123",
        topic: "payment",
        paymentId: "pay_1",
        orderId: "ord_1",
        message: "help",
      }),
    ).toEqual({
      ticketId: "tkt_123",
      topic: "payment",
      paymentId: "pay_1",
      orderId: "ord_1",
      message: "help",
    });
  });

  it("rejects an unsafe ticketId instead of putting it in the URL", () => {
    expect(validateSupportSearch({ ticketId: "bad id/../" }).ticketId).toBeUndefined();
    expect(validateSupportSearch({ ticketId: "tkt_123" }).ticketId).toBe("tkt_123");
  });

  it("opens the matching ticket from initialOpenId", () => {
    const withOpen = renderToStaticMarkup(
      <TicketListAccordion
        tickets={[ticket]}
        onOpenNewTicket={() => undefined}
        initialOpenId="tkt_123"
      />,
    );
    expect(withOpen).toContain("Opened");
    expect(withOpen).toContain("TKT-123");

    const withoutOpen = renderToStaticMarkup(
      <TicketListAccordion tickets={[ticket]} onOpenNewTicket={() => undefined} />,
    );
    expect(withoutOpen).not.toContain("Opened");
  });
});

describe("W7-R1-F7 payment-failure deep-link message", () => {
  it("prefills the payment reference and the reported failure as plain text", () => {
    const description = buildPaymentTicketDescription({
      topic: "payment",
      paymentId: "pay_1",
      message: "Card declined <b>twice</b>",
    });
    expect(description).toContain("pay_1");
    expect(description).toContain("What went wrong: Card declined <b>twice</b>");
  });

  it("caps the message and strips control characters", () => {
    const reported = sanitizeSupportMessage(`  a\n\tb\u0000c  `);
    expect(reported).toBe("a b c");
    const long = sanitizeSupportMessage("x".repeat(SUPPORT_MESSAGE_MAX_LENGTH + 200));
    expect(long).toHaveLength(SUPPORT_MESSAGE_MAX_LENGTH);
  });

  it("uses an honest no-reference sentence when only a message was sent", () => {
    const description = buildPaymentTicketDescription({
      topic: "payment",
      message: "Gateway window closed",
    });
    expect(description).toContain("Something went wrong while I was paying");
    expect(description).toContain("What went wrong: Gateway window closed");
  });

  it("prefills nothing for a non-payment topic or an empty payment link", () => {
    expect(buildPaymentTicketDescription({ topic: "order" })).toBeUndefined();
    expect(buildPaymentTicketDescription({ topic: "payment" })).toBeUndefined();
    expect(buildPaymentTicketDescription({ topic: "payment", message: "   " })).toBeUndefined();
  });
});

describe("C-05 profile notifications ?ref= parsing", () => {
  it("preserves a valid inbox ref through route search validation", () => {
    expect(parseNotificationRefSearch({ ref: "ref_abc-123" })).toEqual({
      ref: "ref_abc-123",
    });
  });

  it("drops an invalid ref rather than navigating from it", () => {
    expect(parseNotificationRefSearch({ ref: "/evil" })).toEqual({});
    expect(parseNotificationRefSearch({ ref: "a b" })).toEqual({});
    expect(parseNotificationRefSearch({})).toEqual({});
  });

  it("returns structured TanStack targets (search/params, not a query in `to`)", () => {
    expect(resolveInboxNavigation("supportReplies", "tkt_123")).toEqual({
      to: "/support",
      search: { ticketId: "tkt_123" },
    });
    expect(resolveInboxNavigation("orderUpdates", "ord_42")).toEqual({
      to: "/orders/$orderId/track",
      params: { orderId: "ord_42" },
    });
    expect(resolveInboxNavigation("orderUpdates", undefined)).toEqual({
      to: "/profile/notifications",
    });
  });
});
