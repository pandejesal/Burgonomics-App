/**
 * Regression (R1-F1): raw Firestore `estimatedAt` can be a Timestamp object or
 * an unparseable string. `getTracking` must treat only finite parseable ISO
 * strings as an ETA — never return NaN (which rendered as "~NaN min").
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  uid: "uid_eta_shapes_1" as string | null,
  getDoc: vi.fn(),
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
  doc: (_db: unknown, _path: string, id: string) => ({ path: `orders/${id}`, id }),
  getDoc: (ref: unknown) => fixture.getDoc(ref),
  getDocFromServer: (ref: unknown) => fixture.getDoc(ref),
}));

import { ordersService } from "./ordersService";

const ORDER_ID = "ord_eta_shapes_1";

function docFor(raw: Record<string, unknown>) {
  fixture.getDoc.mockResolvedValue({ exists: () => true, id: ORDER_ID, data: () => raw });
}

function rawOrder(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: ORDER_ID,
    shortCode: "BG-ETA1",
    fulfillment: "delivery",
    store: { id: "outlet_1", name: "Outlet", address: "", area: "", city: "", phone: "" },
    items: [],
    totals: { grandTotal: 100, subtotal: 100, taxes: 0, packingFee: 0, deliveryFee: 0 },
    placedAt: new Date().toISOString(),
    userId: fixture.uid,
    customerId: fixture.uid,
    status: "PREPARING",
    payment: { method: "cash", label: "Cash", status: "pending" },
    ...overrides,
  };
}

let scope = 0;
beforeEach(() => {
  vi.clearAllMocks();
  scope += 1;
  fixture.uid = `uid_eta_shapes_${scope}`;
  docFor(rawOrder());
});

describe("getTracking estimatedAt boundary validation", () => {
  it("valid future ISO string yields finite minutes remaining", async () => {
    docFor(
      rawOrder({
        estimatedAt: new Date(Date.now() + 30 * 60_000).toISOString(),
      }),
    );
    const result = await ordersService.getTracking(ORDER_ID);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(typeof result.data?.etaMinutes).toBe("number");
    expect(Number.isFinite(result.data?.etaMinutes)).toBe(true);
    expect(result.data?.etaMinutes).toBeGreaterThanOrEqual(29);
    expect(result.data?.etaMinutes).toBeLessThanOrEqual(30);
  });

  it("Firestore-like Timestamp object yields undefined etaMinutes for a non-terminal order", async () => {
    const seconds = Math.floor(Date.now() / 1000) + 1800;
    docFor(rawOrder({ estimatedAt: { seconds, nanoseconds: 0 } }));
    const result = await ordersService.getTracking(ORDER_ID);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data?.status.terminal).toBe(false);
    expect(result.data?.etaMinutes).toBeUndefined();
  });

  it("garbage string yields undefined etaMinutes", async () => {
    docFor(rawOrder({ estimatedAt: "not-a-real-timestamp" }));
    const result = await ordersService.getTracking(ORDER_ID);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data?.etaMinutes).toBeUndefined();
  });

  it("terminal status still forces etaMinutes to 0", async () => {
    docFor(
      rawOrder({
        status: "DELIVERED",
        estimatedAt: new Date(Date.now() + 60 * 60_000).toISOString(),
      }),
    );
    const result = await ordersService.getTracking(ORDER_ID);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data?.status.terminal).toBe(true);
    expect(result.data?.etaMinutes).toBe(0);
  });
});
