/**
 * Tracking freshness (customer tracking audit, High): a FAILED fresh read used
 * to be swallowed, so the screen kept claiming live tracking with the previous
 * stage/ETA (and removed its offline banner) because `getDoc` can also serve the
 * LOCAL CACHE. A failed poll must be part of the snapshot.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  uid: "uid_tracking_fresh_1" as string | null,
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

const ORDER_ID = "ord_tracking_fresh_1";

function rawOrder(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: ORDER_ID,
    shortCode: "BG-FRESH1",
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

beforeEach(() => {
  vi.clearAllMocks();
  fixture.uid = "uid_tracking_fresh_1";
});

describe("getTracking freshness flag", () => {
  it("returns refreshFailed when the fresh read fails, keeping the last known state", async () => {
    fixture.getDoc.mockResolvedValue({
      exists: () => true,
      id: ORDER_ID,
      data: () => rawOrder(),
    });
    const first = await ordersService.getTracking(ORDER_ID);
    expect(first.success).toBe(true);
    if (first.success) {
      expect((first.data as any)?.refreshFailed).toBeUndefined();
    }

    fixture.getDoc.mockRejectedValue(new Error("network down"));
    const second = await ordersService.getTracking(ORDER_ID);
    expect(second.success).toBe(true);
    if (second.success) {
      // The status is the last known one, flagged NOT fresh.
      expect((second.data as any)?.refreshFailed).toBe(true);
      expect((second.data as any)?.status?.code).toBe("PREPARING");
    }
  });

  it("evicts the cached order and returns ok(null) when the server read confirms absence/revocation", async () => {
    fixture.getDoc.mockResolvedValue({
      exists: () => true,
      id: ORDER_ID,
      data: () => rawOrder(),
    });
    const first = await ordersService.getTracking(ORDER_ID);
    expect(first.success).toBe(true);
    if (first.success) expect(first.data).not.toBeNull();

    fixture.getDoc.mockResolvedValue({
      exists: () => false,
      id: ORDER_ID,
      data: () => undefined,
    });
    const second = await ordersService.getTracking(ORDER_ID);
    expect(second.success).toBe(true);
    if (second.success) expect(second.data).toBeNull();
  });
});
