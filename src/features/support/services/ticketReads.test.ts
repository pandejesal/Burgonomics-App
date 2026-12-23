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
