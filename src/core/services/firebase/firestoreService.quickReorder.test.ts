import { beforeEach, describe, expect, it, vi } from "vitest";
import { getDocs } from "firebase/firestore";

// Real firestoreService, stubbed Firestore client: the two-field quick-reorder
// fan-out runs its actual query → mapping path without Firebase init.
vi.mock("firebase/firestore", () => ({
  collection: vi.fn(() => ({})),
  query: vi.fn((...args: unknown[]) => args),
  where: vi.fn((field: string) => ({ field })),
  orderBy: vi.fn(() => ({})),
  limit: vi.fn(() => ({})),
  getDocs: vi.fn(),
  getDoc: vi.fn(),
  doc: vi.fn(() => ({})),
  Timestamp: { now: vi.fn() },
}));
vi.mock("@/core/config/firebase", () => ({ db: {} }));

import { firestoreService } from "./firestoreService";

const getDocsMock = vi.mocked(getDocs);

function snap(docs: Array<{ id: string; data: Record<string, unknown> }>): unknown {
  return { docs: docs.map((d) => ({ id: d.id, data: () => d.data })) };
}

const ISO = "2026-10-20T10:00:00.000Z";
const MS = Date.parse(ISO);

beforeEach(() => {
  getDocsMock.mockReset();
});

describe("firestoreService.getQuickReorder", () => {
  it("parses a Firestore Timestamp createdAt instead of showing 'just now'", async () => {
    getDocsMock
      .mockResolvedValueOnce(
        snap([
          {
            id: "o-ts",
            data: {
              items: [{ name: "Cheese Burst Burger" }],
              totals: { grandTotal: 499 },
              createdAt: { toDate: () => new Date(MS) },
            },
          },
        ]) as never,
      )
      .mockResolvedValueOnce(snap([]) as never);

    const result = await firestoreService.getQuickReorder("uid-1");

    expect(result.degraded).toBe(false);
    expect(result.items).toHaveLength(1);
    expect(result.items[0].placedAt).toBe(ISO);
    expect(result.items[0].total).toBe(499);
    expect(result.items[0].totalLabel).toBe("₹499.00");
  });

  it("parses epoch-ms, epoch-seconds/{seconds,nanoseconds} and ISO string dates", async () => {
    getDocsMock
      .mockResolvedValueOnce(
        snap([
          { id: "o-ms", data: { items: [{ name: "A" }], total: 100, createdAt: MS } },
          {
            id: "o-sec",
            data: {
              items: [{ name: "B" }],
              total: 200,
              createdAt: { seconds: MS / 1000, nanoseconds: 0 },
            },
          },
          { id: "o-str", data: { items: [{ name: "C" }], total: 300, createdAt: ISO } },
          { id: "o-placed", data: { items: [{ name: "D" }], total: 400, placedAt: MS } },
        ]) as never,
      )
      .mockResolvedValueOnce(snap([]) as never);

    const result = await firestoreService.getQuickReorder("uid-1");

    expect(result.items.map((i) => i.placedAt)).toEqual([ISO, ISO, ISO, ISO]);
  });

  it("leaves placedAt null (never now) when no date is parseable", async () => {
    getDocsMock
      .mockResolvedValueOnce(
        snap([
          { id: "o-none", data: { items: [{ name: "A" }], total: 100 } },
          { id: "o-bad", data: { items: [{ name: "B" }], total: 100, createdAt: "not-a-date" } },
        ]) as never,
      )
      .mockResolvedValueOnce(snap([]) as never);

    const result = await firestoreService.getQuickReorder("uid-1");

    expect(result.items.map((i) => i.placedAt)).toEqual([null, null]);
  });

  it("labels an unknown total honestly instead of showing 0, while a real 0 stays 0", async () => {
    getDocsMock
      .mockResolvedValueOnce(
        snap([
          { id: "o-unknown", data: { items: [{ name: "A" }], createdAt: ISO } },
          { id: "o-free", data: { items: [{ name: "B" }], total: 0, createdAt: ISO } },
          { id: "o-nan", data: { items: [{ name: "C" }], total: Number.NaN, createdAt: ISO } },
        ]) as never,
      )
      .mockResolvedValueOnce(snap([]) as never);

    const result = await firestoreService.getQuickReorder("uid-1");
    const [unknown, free, nan] = result.items;

    expect(unknown.total).toBeNull();
    expect(unknown.totalLabel).toBe("Total unavailable");
    expect(free.total).toBe(0);
    expect(free.totalLabel).toBe("₹0.00");
    expect(nan.total).toBeNull();
    expect(nan.totalLabel).toBe("Total unavailable");
  });

  it("flags degraded (not an honest empty rail) when every query fails", async () => {
    getDocsMock
      .mockRejectedValueOnce(new Error("permission-denied"))
      .mockRejectedValueOnce(new Error("permission-denied"));

    const result = await firestoreService.getQuickReorder("uid-1");

    expect(result).toEqual({ items: [], degraded: true });
  });

  it("returns partial items flagged degraded when one field query fails", async () => {
    getDocsMock
      .mockRejectedValueOnce(new Error("index-missing"))
      .mockResolvedValueOnce(
        snap([
          { id: "o-legacy", data: { items: [{ name: "Legacy" }], total: 150, createdAt: ISO } },
        ]) as never,
      );

    const result = await firestoreService.getQuickReorder("uid-1");

    expect(result.degraded).toBe(true);
    expect(result.items.map((i) => i.id)).toEqual(["o-legacy"]);
  });

  it("honest empty history is items: [] with degraded: false", async () => {
    getDocsMock.mockResolvedValueOnce(snap([]) as never).mockResolvedValueOnce(snap([]) as never);

    const result = await firestoreService.getQuickReorder("uid-1");

    expect(result).toEqual({ items: [], degraded: false });
  });
});
