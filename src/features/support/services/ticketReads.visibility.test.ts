import { describe, expect, it, vi } from "vitest";

vi.mock("@/core/config/firebase", () => ({
  db: { __fake: true },
}));

import { mapTicketDoc } from "./ticketReads";

describe("mapTicketDoc timestamp normalization (R1-P3-2)", () => {
  it("converts a valid epoch-ms createdAt to ISO", () => {
    const row = mapTicketDoc("t1", { createdAt: 1_700_000_000_000 });
    expect(row?.createdAt).toBe(new Date(1_700_000_000_000).toISOString());
  });

  it("does not throw on out-of-range numeric timestamps and falls back safely", () => {
    const row = mapTicketDoc("t1", { createdAt: 1e300, resolvedAt: 8.64e15 + 1 });
    expect(row?.createdAt).toBe(new Date(0).toISOString());
    expect(row?.resolvedAt).toBeUndefined();
  });
});

/**
 * The customer timeline reader was a DENYLIST (`visibility === "internal"`),
 * so any future staff-only marker leaked to the customer. It is now an
 * allowlist: absent/null/"customer" only.
 */
describe("timeline visibility is an allowlist", () => {
  const event = (visibility: unknown, text: string) => ({
    action: "message_added",
    message: text,
    actorRole: "support",
    visibility,
    timestamp: "2026-12-14T10:00:00.000Z",
  });

  it("keeps customer-visible and legacy (absent) markers", () => {
    const row = mapTicketDoc("t1", {
      timeline: [event("customer", "visible reply"), event(undefined, "legacy reply")],
    });
    expect(row?.messages?.map((m) => m.text)).toEqual(["visible reply", "legacy reply"]);
  });

  it.each(["internal", "staff", "private", "STUFF_ONLY"])(
    "drops the staff-only marker %j instead of trusting a value it does not know",
    (visibility) => {
      const row = mapTicketDoc("t1", {
        timeline: [event(visibility, "secret note"), event("customer", "visible reply")],
      });
      expect(row?.messages?.map((m) => m.text)).toEqual(["visible reply"]);
    },
  );
});
