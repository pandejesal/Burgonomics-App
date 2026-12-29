/**
 * Cold-start cache contract for the ticket thread (Loop fix A).
 *
 * `sanitizeCachedTickets` used to force `messages: []`, so after a cold start a
 * customer saw "No response yet" even though staff had replied. The cache is
 * now validated and preserved:
 *  - valid customer-visible entries survive (both roles, ISO-normalised time),
 *  - internal-visibility entries (and unknown visibility) are dropped,
 *  - malformed entries / a malformed messages field degrade to an empty thread,
 *  - count, id, author and text length are capped,
 *  - the preserved thread actually renders in the expanded ticket row.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactNode } from "react";
import {
  readCachedTickets,
  sanitizeCachedMessages,
  sanitizeCachedTickets,
  ticketsKeyFor,
  type CustomerTicket,
} from "./useCustomerTickets";
vi.mock("@tanstack/react-router", () => ({
  useLocation: () => ({ pathname: "/support", search: {}, searchStr: "" }),
  Link: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));

import { TicketListAccordion } from "@/features/support/components/TicketListAccordion";

class FakeStorage {
  data = new Map<string, string>();
  getItem = (k: string) => this.data.get(k) ?? null;
  setItem = (k: string, v: string) => void this.data.set(k, v);
  removeItem = (k: string) => void this.data.delete(k);
  clear = () => this.data.clear();
}

const AT = "2026-11-02T10:15:00.000Z";

const customerMessage = {
  id: "msg_customer",
  authorName: "You",
  authorRole: "customer" as const,
  text: "Thanks for the update",
  at: AT,
};

const supportMessage = {
  id: "msg_support",
  authorName: "Priya",
  authorRole: "support" as const,
  text: "We checked with the kitchen",
  at: AT,
};

function cachedTicket(overrides: Partial<CustomerTicket> = {}): CustomerTicket {
  return {
    id: "tkt_1",
    ticketNumber: "TKT-1",
    category: "OTHER",
    categoryLabel: "General Query or Feedback",
    description: "Cold burger on arrival",
    photos: [],
    status: "OPEN",
    priority: "normal",
    escalationLevel: 1,
    createdAt: "2026-11-01T00:00:00.000Z",
    slaMinutes: null,
    ...overrides,
  };
}

beforeEach(() => {
  vi.stubGlobal("localStorage", new FakeStorage());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("cached ticket thread survives a cold start", () => {
  it("preserves valid customer and support messages from the cache", () => {
    const out = sanitizeCachedTickets([
      cachedTicket({ messages: [customerMessage, supportMessage] }),
    ]);

    expect(out).toHaveLength(1);
    expect(out[0].messages).toEqual([customerMessage, supportMessage]);
  });

  it("drops internal-visibility entries (and unknown visibility) but keeps legacy entries", () => {
    const messages = sanitizeCachedMessages([
      customerMessage,
      {
        ...supportMessage,
        id: "msg_internal",
        visibility: "internal",
        text: "Chargeback suspected",
      },
      { ...supportMessage, id: "msg_unknown_vis", visibility: "staff" },
      { ...supportMessage, id: "msg_legacy", visibility: undefined },
    ]);

    expect(messages.map((m) => m.id)).toEqual(["msg_customer", "msg_legacy"]);
    expect(messages.map((m) => m.text)).not.toContain("Chargeback suspected");
  });

  it("drops malformed entries instead of crashing", () => {
    const messages = sanitizeCachedMessages([
      null,
      42,
      "not-a-message",
      {},
      { id: "no_role", text: "hi", at: AT },
      { id: "bad_role", authorRole: "admin", text: "hi", at: AT },
      { id: "no_text", authorRole: "support", at: AT },
      { id: "bad_time", authorRole: "support", text: "hi", at: "not-a-date" },
      supportMessage,
    ]);

    expect(messages).toEqual([supportMessage]);
  });

  it("accepts the legacy role/timestamp aliases and normalises the timestamp", () => {
    const out = sanitizeCachedMessages([
      { id: "m1", role: "customer", text: "hello", timestamp: AT },
    ]);

    expect(out).toEqual([
      { id: "m1", authorName: "You", authorRole: "customer", text: "hello", at: AT },
    ]);
  });

  it("caps the thread count and each message's text/id length", () => {
    const many = Array.from({ length: 80 }, (_, i) => ({
      ...supportMessage,
      id: `m${i}`,
    }));
    expect(sanitizeCachedMessages(many)).toHaveLength(50);
    // The cap keeps the NEWEST 50 (a thread is stored oldest -> newest), the
    // same direction as the live append's slice(-50): the oldest cap hid the
    // newest support reply on an offline cold start.
    expect(sanitizeCachedMessages(many).map((m) => m.id)).toEqual(
      Array.from({ length: 50 }, (_, i) => `m${i + 30}`),
    );

    const [long] = sanitizeCachedMessages([
      { ...supportMessage, id: "x".repeat(500), text: "y".repeat(5000) },
    ]);
    expect(long.id).toHaveLength(128);
    expect(long.text).toHaveLength(2000);
  });

  it("degrades a malformed messages field to an empty thread", () => {
    for (const bad of ["nope", 42, {}, [null, { id: 7 }], undefined]) {
      expect(sanitizeCachedMessages(bad)).toEqual([]);
      const [t] = sanitizeCachedTickets([cachedTicket({ messages: bad as never })]);
      expect(t.messages).toEqual([]);
    }
  });

  it("de-duplicates messages by id", () => {
    expect(sanitizeCachedMessages([supportMessage, { ...supportMessage }])).toHaveLength(1);
  });

  it("keeps all 50 tickets the ticket read returns (the old cap kept only 20)", () => {
    // ticketReads fetches 50; the cache/rendered cap must not silently drop
    // rows 21-50 after paying to read them.
    const fifty = Array.from({ length: 50 }, (_, i) => ({
      ...cachedTicket(),
      id: `t_${i}`,
    }));
    expect(sanitizeCachedTickets(fifty)).toHaveLength(50);

    const sixty = Array.from({ length: 60 }, (_, i) => ({
      ...cachedTicket(),
      id: `t_${i}`,
    }));
    expect(sanitizeCachedTickets(sixty)).toHaveLength(50);
    // Server order is newest-first, so the cap keeps the newest half.
    expect(sanitizeCachedTickets(sixty).map((t) => t.id)).toEqual(
      Array.from({ length: 50 }, (_, i) => `t_${i}`),
    );
  });

  it("clears a corrupt (unparseable) cache instead of re-parsing it every cold start", () => {
    const storage = localStorage as unknown as FakeStorage;
    storage.setItem(ticketsKeyFor("uid_a"), "{not json");
    expect(readCachedTickets(ticketsKeyFor("uid_a"))).toEqual([]);
    expect(storage.getItem(ticketsKeyFor("uid_a"))).toBeNull();
  });

  it("reads the preserved thread back from uid-scoped storage", () => {
    const storage = localStorage as unknown as FakeStorage;
    storage.setItem(
      ticketsKeyFor("uid_a"),
      JSON.stringify([cachedTicket({ messages: [customerMessage, supportMessage] })]),
    );

    const [ticket] = readCachedTickets(ticketsKeyFor("uid_a"));

    expect(ticket.messages?.map((m) => m.text)).toEqual([
      "Thanks for the update",
      "We checked with the kitchen",
    ]);
  });

  it("renders the cached thread in the expanded row on cold start", () => {
    const storage = localStorage as unknown as FakeStorage;
    storage.setItem(
      ticketsKeyFor("uid_a"),
      JSON.stringify([cachedTicket({ messages: [supportMessage, customerMessage] })]),
    );
    const cached = readCachedTickets(ticketsKeyFor("uid_a"));

    const html = renderToStaticMarkup(
      <TicketListAccordion
        tickets={cached}
        onOpenNewTicket={() => undefined}
        initialOpenId="tkt_1"
      />,
    );

    expect(html).toContain("We checked with the kitchen");
    expect(html).toContain("Thanks for the update");
    expect(html).not.toContain("No response yet");
  });
});
