/**
 * Regression: a cached order with a null/missing `status` must not make
 * getTracking throw on a tracking deep link — it returns the honest
 * unknown status meta with every timeline step still future.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  uid: "uid_missing_status_1" as string | null,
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

const ORDER_ID = "ord_missing_status_1";

function docFor(raw: Record<string, unknown>) {
  fixture.getDoc.mockResolvedValue({ exists: () => true, id: ORDER_ID, data: () => raw });
}

function rawOrder(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: ORDER_ID,
    shortCode: "BG-MS1",
    fulfillment: "delivery",
    store: { id: "outlet_1", name: "Outlet", address: "", area: "", city: "", phone: "" },
    items: [],
    totals: { grandTotal: 100, subtotal: 100, taxes: 0, packingFee: 0, deliveryFee: 0 },
    placedAt: new Date().toISOString(),
    userId: fixture.uid,
    customerId: fixture.uid,
    payment: { method: "cash", label: "Cash", status: "pending" },
    ...overrides,
  };
}

let scope = 0;
beforeEach(() => {
  vi.clearAllMocks();
  scope += 1;
  fixture.uid = `uid_missing_status_${scope}`;
  docFor(rawOrder({ status: null }));
});

describe("getTracking with a missing/null cached status", () => {
  it("null status returns honest unknown meta instead of throwing", async () => {
    const result = await ordersService.getTracking(ORDER_ID);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data?.status).toMatchObject({
      code: "UNKNOWN",
      label: "Update in progress",
      kind: "unknown",
      terminal: false,
    });
    expect(result.data?.steps.length).toBeGreaterThan(0);
    expect(result.data?.steps.every((s) => s.state === "future")).toBe(true);
    expect(result.data?.etaMinutes).not.toBe(0);
  });

  it("missing status key also returns unknown meta instead of throwing", async () => {
    docFor(rawOrder());
    const result = await ordersService.getTracking(ORDER_ID);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data?.status).toMatchObject({
      code: "UNKNOWN",
      kind: "unknown",
      terminal: false,
    });
  });
});
