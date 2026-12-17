/**
 * Regression: (1) a CONFIRMED order — the state the server's payment-confirm
 * and kitchen-accept write — must land on the first ("Order confirmed")
 * timeline step as current, not render every step future; normalized step
 * timestamps must be stamped under the recipe code. (2) Legacy flat-string
 * (and code-only) `status` docs must hydrate to catalog meta at ingest, or
 * listOrders quarantines them out of history and tracking reads `.code` off
 * a string.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  uid: "uid_reg_a" as string | null,
  getDoc: vi.fn(),
  getDocs: vi.fn(),
}));

vi.mock("@/core/config/firebase", () => ({
  auth: {
    get currentUser() {
      return fixture.uid ? { uid: fixture.uid } : null;
    },
    authStateReady: () => Promise.resolve(),
  },
  db: { kind: "db" },
}));
vi.mock("firebase/firestore", () => ({
  doc: (_db: unknown, path: string, id: string) => ({ path: `orders/${id}`, id }),
  getDoc: (ref: unknown) => fixture.getDoc(ref),
  getDocFromServer: (ref: unknown) => fixture.getDoc(ref),
  collection: (_db: unknown, path: string) => ({ path }),
  query: (ref: unknown, ...constraints: unknown[]) => ({ ref, constraints }),
  where: (field: string, op: string, value: unknown) => ({ field, op, value }),
  getDocs: (q: unknown) => fixture.getDocs(q),
}));

import { ordersService } from "./ordersService";

const ORDER_ID = "ord_reg_1";

function rawOrder(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const now = new Date().toISOString();
  return {
    id: ORDER_ID,
    shortCode: "BG-R1",
    fulfillment: "delivery",
    status: { code: "CONFIRMED", label: "Order confirmed", kind: "upcoming", terminal: false },
    store: { id: "outlet_1", name: "Outlet", address: "", area: "", city: "", phone: "" },
    items: [],
    totals: {
      grandTotal: 420,
      subtotal: 420,
      taxes: 0,
      packingFee: 0,
      deliveryFee: 0,
      promoDiscount: 0,
    },
    placedAt: now,
    updatedAt: now,
    userId: fixture.uid,
    customerId: fixture.uid,
    payment: { method: "online", label: "Paid", status: "completed" },
    ...overrides,
  };
}

function docFor(raw: Record<string, unknown>) {
  fixture.getDoc.mockResolvedValue({ exists: () => true, id: ORDER_ID, data: () => raw });
  const docs = [{ id: ORDER_ID, data: () => raw }];
  fixture.getDocs.mockResolvedValue({
    size: docs.length,
    empty: false,
    docs,
    forEach: (cb: (d: unknown) => void) => docs.forEach(cb),
  });
}

let scope = 0;
beforeEach(() => {
  vi.clearAllMocks();
  scope += 1;
  fixture.uid = `uid_reg_${scope}`;
  docFor(rawOrder());
});

describe("timeline: CONFIRMED is the current first step, not all-future", () => {
  it("delivery CONFIRMED tracking shows step 1 current with the CONFIRMED code preserved", async () => {
    const result = await ordersService.getTracking(ORDER_ID);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data?.status.code).toBe("CONFIRMED");
    const steps = result.data?.steps ?? [];
    expect(steps[0]).toMatchObject({ code: "PLACED", state: "current" });
    expect(steps.slice(1).every((s) => s.state === "future")).toBe(true);
  });

  it("dine-in DELIVERED stamps its time on the normalized COMPLETED step", async () => {
    const placedAt = new Date(Date.now() - 30 * 60_000).toISOString();
    const updatedAt = new Date(Date.now() - 5 * 60_000).toISOString();
    docFor(
      rawOrder({
        fulfillment: "dinein",
        status: { code: "DELIVERED", label: "Delivered", kind: "completed", terminal: true },
        placedAt,
        updatedAt,
      }),
    );
    const result = await ordersService.getTracking(ORDER_ID);
    expect(result.success).toBe(true);
    if (!result.success) return;
    const last = result.data?.steps.at(-1);
    expect(last).toMatchObject({ code: "COMPLETED", state: "current", timestamp: updatedAt });
  });
});

describe("status ingest: flat-string and code-only statuses hydrate to meta", () => {
  it("flat-string PREPARING order appears in ongoing history with catalog meta", async () => {
    docFor(rawOrder({ status: "PREPARING" }));
    const fetched = await ordersService.getOrder(ORDER_ID);
    expect(fetched.success).toBe(true);
    if (fetched.success) {
      expect(fetched.data?.status).toMatchObject({
        code: "PREPARING",
        kind: "in_progress",
        terminal: false,
      });
    }
    const list = await ordersService.listOrders({ bucket: "ongoing" });
    expect(list.success).toBe(true);
    if (list.success) expect(list.data.items.map((o) => o.id)).toContain(ORDER_ID);
  });

  it("code-only status object gains kind/terminal and tracks as current", async () => {
    docFor(rawOrder({ status: { code: "OUT_FOR_DELIVERY" } }));
    const result = await ordersService.getTracking(ORDER_ID);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data?.status).toMatchObject({
      code: "OUT_FOR_DELIVERY",
      kind: "in_progress",
      terminal: false,
    });
    expect(result.data?.steps.find((s) => s.code === "OUT_FOR_DELIVERY")?.state).toBe("current");
  });
});
