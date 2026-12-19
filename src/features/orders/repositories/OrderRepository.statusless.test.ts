/** @vitest-environment jsdom */
/**
 * W15-R1-F01: the REAL repository read/store path for a status-less doc.
 *
 * `OrderRepository.getOrder` → `ordersService.getOrder` → `orderFromFirestore`
 * → `useOrdersStore.upsert`. A legacy document with no usable status used to
 * hydrate an `Order` without `status` and then throw inside the store upsert
 * (`order.status.terminal`). Only the Firestore boundary is faked here.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  uid: "uid_repo_statusless" as string | null,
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
  doc: (_db: unknown, path: string, id: string) => ({ path: `${path}/${id}`, id }),
  getDoc: (ref: unknown) => fixture.getDoc(ref),
  getDocFromServer: (ref: unknown) => fixture.getDoc(ref),
  collection: (_db: unknown, path: string) => ({ path, kind: "collection" }),
  query: (ref: unknown, ...constraints: unknown[]) => ({ ...(ref as object), constraints }),
  where: (field: string, op: string, value: unknown) => ({ field, op, value }),
  getDocs: (q: unknown) => fixture.getDocs(q),
  onSnapshot: () => () => {},
}));

vi.mock("@/core/network/httpClient", () => ({
  httpClient: { post: vi.fn(), get: vi.fn() },
}));

import { OrderRepository } from "./OrderRepository";
import { useOrdersStore } from "@/features/orders/state/ordersStore";

function rawOrder(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const now = new Date().toISOString();
  return {
    shortCode: "BG-LEGACY",
    fulfillment: "delivery",
    store: { id: "outlet_1", name: "Outlet", address: "", area: "", city: "", phone: "" },
    items: [],
    totals: { grandTotal: 100, subtotal: 100, taxes: 0, packingFee: 0, deliveryFee: 0 },
    placedAt: now,
    updatedAt: now,
    userId: fixture.uid,
    customerId: fixture.uid,
    payment: { method: "cash", label: "Cash", status: "pending" },
    ...overrides,
  };
}

function docFor(id: string, raw: Record<string, unknown>) {
  fixture.getDoc.mockResolvedValue({ exists: () => true, id, data: () => raw });
}

const repository = new OrderRepository();

beforeEach(() => {
  vi.clearAllMocks();
  useOrdersStore.getState().clearAll();
  window.localStorage.clear();
});

describe("OrderRepository.getOrder on a status-less legacy document", () => {
  it("resolves without throwing and stores the normalized order", async () => {
    const id = "ord_repo_statusless_1";
    docFor(id, rawOrder());
    useOrdersStore.getState().setActiveOrderId(id);

    const res = await repository.getOrder(id);

    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data?.status).toEqual({
      code: "UNKNOWN",
      label: "Update in progress",
      kind: "unknown",
      terminal: false,
    });
    const stored = useOrdersStore.getState();
    expect(stored.byId[id].status).toMatchObject({
      code: "UNKNOWN",
      label: "Update in progress",
    });
    // Unknown is non-terminal: the in-flight order pointer survives.
    expect(stored.activeOrderId).toBe(id);
  });

  it("clears the active pointer only when the resolved status is terminal", async () => {
    const id = "ord_repo_statusless_2";
    docFor(
      id,
      rawOrder({
        status: { code: "DELIVERED", label: "Delivered", kind: "completed", terminal: true },
      }),
    );
    useOrdersStore.getState().setActiveOrderId(id);

    const res = await repository.getOrder(id);

    expect(res.success).toBe(true);
    expect(useOrdersStore.getState().activeOrderId).toBeNull();
  });

  it("builds the share message with the honest unknown label", async () => {
    const id = "ord_repo_statusless_3";
    docFor(id, rawOrder());

    const res = await repository.buildShareMessage(id);

    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data.text).toContain("Update in progress");
    expect(res.data.text).not.toContain("undefined");
  });
});
