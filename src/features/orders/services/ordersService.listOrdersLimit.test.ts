import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Bounded customer listOrders Firestore read:
 * - canonical `where("customerId", "==", uid)` carries `limit(200)` (or
 *   `query.limitCount`) and NO new `orderBy` (no composite index needed,
 *   rules `orderBelongsToCaller` provable from `customerId == uid`);
 * - legacy `userId` fallback also carries the same `limit`;
 * - mapping/sorting is unchanged and page/pageSize/hasMore paginate honestly
 *   within the bounded session window (so `orders.index.tsx` "load more"
 *   continues to work and ends cleanly at the window boundary).
 */

const fixture = vi.hoisted(() => ({
  currentUser: null as { uid: string } | null,
  getDocs: vi.fn(),
  limit: vi.fn((n: number) => ({ __limit: n })),
  where: vi.fn((field: string, op: string, value: unknown) => ({ field, op, value })),
  queryCalls: [] as unknown[][],
}));

vi.mock("@/core/config/firebase", () => ({
  auth: {
    get currentUser() {
      return fixture.currentUser;
    },
    authStateReady: () => Promise.resolve(),
  },
  db: { kind: "db" },
}));

vi.mock("firebase/firestore", () => ({
  collection: (_db: unknown, path: string) => ({ path }),
  doc: (_db: unknown, path: string, id: string) => ({ path, id }),
  query: (ref: unknown, ...constraints: unknown[]) => {
    fixture.queryCalls.push(constraints);
    return { ref, constraints };
  },
  where: (...args: [string, string, unknown]) => fixture.where(...args),
  limit: (n: number) => fixture.limit(n),
  getDocs: (q: unknown) => fixture.getDocs(q),
  getDoc: vi.fn(),
}));

vi.mock("@/core/logging/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@/core/config/functionsBase", () => ({
  defaultFunctionsBase: () => "https://fn.test/api",
}));
vi.mock("@/core/network/httpClient", () => ({
  httpClient: { post: vi.fn(async () => ({ data: {} })) },
}));

import {
  ordersService,
  DEFAULT_ORDER_HISTORY_READ_LIMIT,
} from "@/features/orders/services/ordersService";

const rawOrder = (id: string, uid: string, placedAtMs: number, field = "customerId") => ({
  id,
  customerId: field === "customerId" ? uid : undefined,
  userId: uid,
  ...(field === "userId" ? { customerId: undefined } : {}),
  shortCode: id.toUpperCase(),
  status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
  fulfillment: "takeaway",
  store: { id: "s1", name: "Outlet", address: "", area: "", city: "", phone: "" },
  items: [],
  totals: {
    subtotal: 100,
    taxes: 0,
    packingFee: 0,
    deliveryFee: 0,
    promoDiscount: 0,
    grandTotal: 100,
  },
  placedAt: new Date(placedAtMs).toISOString(),
  createdAt: { toMillis: () => placedAtMs },
  payment: { method: "online", label: "Pay Online", status: "pending" },
});

const snapshotOf = (rows: Array<Record<string, unknown>>) => ({
  size: rows.length,
  empty: rows.length === 0,
  docs: rows.map((r) => ({ id: String(r.id), data: () => r })),
  forEach: (cb: (d: { id: string; data: () => unknown }) => void) =>
    rows.forEach((r) => cb({ id: String(r.id), data: () => r })),
});

/** Simulates Firestore: applies equality `where` + `limit` constraints. */
function mockFirestoreDataset(rowsByField: Record<string, Array<Record<string, unknown>>>) {
  fixture.getDocs.mockImplementation(async (q: any) => {
    const constraints: any[] = q.constraints;
    const whereC = constraints.find((c) => c?.field && c?.op === "==");
    const limitC = constraints.find((c) => typeof c?.__limit === "number");
    const pool = whereC ? (rowsByField[whereC.field] ?? []) : [];
    const filtered = whereC
      ? pool.filter((row) => (row[whereC.field] ?? undefined) === whereC.value)
      : pool;
    const sliced = limitC ? filtered.slice(0, limitC.__limit) : filtered;
    return snapshotOf(sliced);
  });
}

beforeEach(() => {
  fixture.currentUser = null;
  fixture.getDocs.mockReset();
  fixture.limit.mockClear();
  fixture.where.mockClear();
  fixture.queryCalls = [];
});

describe("ordersService.listOrders bounded server window", () => {
  it("includes limit(200) (and no orderBy) on customerId query and maps/sorts as before", async () => {
    const uid = "uid_bounded_default";
    fixture.currentUser = { uid };
    mockFirestoreDataset({
      customerId: [
        rawOrder("ord_old", uid, Date.parse("2026-12-01T10:00:00.000Z")),
        rawOrder("ord_new", uid, Date.parse("2026-12-03T10:00:00.000Z")),
        rawOrder("ord_mid", uid, Date.parse("2026-12-02T10:00:00.000Z")),
      ],
    });

    const res = await ordersService.listOrders({
      sort: "recent",
      page: 1,
      pageSize: 20,
      forceRefresh: true,
    });

    expect(DEFAULT_ORDER_HISTORY_READ_LIMIT).toBe(200);
    expect(fixture.limit).toHaveBeenCalledWith(200);
    expect(fixture.where).toHaveBeenCalledWith("customerId", "==", uid);
    expect(fixture.queryCalls[0]).toHaveLength(2); // [where(...), limit(...)] — NO orderBy
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data.items.map((o) => o.id)).toEqual(["ord_new", "ord_mid", "ord_old"]);
    expect(res.data.total).toBe(3);
    expect(res.data.hasMore).toBe(false);
  });

  it("honours custom limitCount and applies the same bound to legacy userId fallback", async () => {
    const uid = "uid_bounded_legacy";
    fixture.currentUser = { uid };
    // Legacy docs carry ONLY userId (customerId absent) — matches rules fallback shape.
    const legacyRows = Array.from({ length: 120 }, (_, i) => {
      const row: Record<string, unknown> = rawOrder(`leg_${i}`, uid, 1000 + i, "userId");
      delete row.customerId;
      return row;
    });
    mockFirestoreDataset({ userId: legacyRows });

    const res = await ordersService.listOrders({
      forceRefresh: true,
      sort: "recent",
      limitCount: 50,
      page: 1,
      pageSize: 10,
    });

    expect(fixture.limit).toHaveBeenCalledWith(50);
    expect(fixture.where).toHaveBeenCalledWith("customerId", "==", uid);
    expect(fixture.where).toHaveBeenCalledWith("userId", "==", uid);
    expect(res.success).toBe(true);
    if (!res.success) return;
    // 120 legacy rows capped at 50 server docs; page 1 serves 10 with hasMore=true.
    expect(res.data.items).toHaveLength(10);
    expect(res.data.total).toBe(50);
    expect(res.data.hasMore).toBe(true);
  });

  it("keeps orders.index.tsx page/pageSize 'load more' pagination working inside the bounded window and ends hasMore honestly", async () => {
    const uid = "uid_bounded_paging";
    fixture.currentUser = { uid };
    // 25 orders in server window — default bound 200 fetches all 25 in one read.
    mockFirestoreDataset({
      customerId: Array.from({ length: 25 }, (_, i) => rawOrder(`p_${i}`, uid, 10_000 - i * 1000)),
    });

    const page1 = await ordersService.listOrders({ page: 1, pageSize: 10, forceRefresh: true });
    expect(page1.success && page1.data.items.length).toBe(10);
    expect(page1.success && page1.data.hasMore).toBe(true);

    fixture.getDocs.mockClear();
    const page2 = await ordersService.listOrders({ page: 2, pageSize: 10 });
    expect(fixture.getDocs).not.toHaveBeenCalled(); // served from session window cache
    expect(page2.success && page2.data.items.length).toBe(10);

    const page3 = await ordersService.listOrders({ page: 3, pageSize: 10 });
    expect(page3.success && page3.data.items.length).toBe(5);
    expect(page3.success && page3.data.hasMore).toBe(false);

    if (page1.success && page2.success && page3.success) {
      const ids = [...page1.data.items, ...page2.data.items, ...page3.data.items].map((o) => o.id);
      expect(new Set(ids).size).toBe(25);
    }
  });
});
