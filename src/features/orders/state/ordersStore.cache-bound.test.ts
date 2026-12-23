/**
 * Bounded order cache (customer offline/persistence audit): with no cap a
 * long-lived device retained every order doc ever read per account and filled
 * localStorage until the quota failed every later store write.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { MAX_CACHED_ORDERS, useOrdersStore } from "./ordersStore";

const order = (id: string) =>
  ({
    id,
    status: "DELIVERED",
    branchId: "br_hl",
    items: [],
    total: 100,
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
  }) as any;

beforeEach(() => {
  useOrdersStore.getState().clearAll();
});

describe("ordersStore cache bound", () => {
  it("evicts the OLDEST cached order once the cap is exceeded", () => {
    for (let i = 0; i <= MAX_CACHED_ORDERS; i += 1) {
      useOrdersStore.getState().upsert(order(`ord_${i}`));
    }
    const state = useOrdersStore.getState();
    expect(state.ids).toHaveLength(MAX_CACHED_ORDERS);
    // The newest row is present; the very first one fell off.
    expect(state.ids[0]).toBe(`ord_${MAX_CACHED_ORDERS}`);
    expect(state.byId[`ord_${MAX_CACHED_ORDERS}`]).toBeDefined();
    expect(state.byId.ord_0).toBeUndefined();
    expect(state.ids).not.toContain("ord_0");
  });

  it("clears the active pointer when its order is evicted by the cap", () => {
    useOrdersStore.getState().upsert(order("ord_active_old"));
    useOrdersStore.getState().setActiveOrderId("ord_active_old");
    for (let i = 0; i < MAX_CACHED_ORDERS; i += 1) {
      useOrdersStore.getState().upsert(order(`ord_new_${i}`));
    }
    const state = useOrdersStore.getState();
    expect(state.byId.ord_active_old).toBeUndefined();
    // A dangling id would point at an order no screen can resolve.
    expect(state.activeOrderId).toBeNull();
  });

  it("an update of an existing order neither evicts nor reorders", () => {
    for (let i = 0; i < MAX_CACHED_ORDERS; i += 1) {
      useOrdersStore.getState().upsert(order(`ord_${i}`));
    }
    const before = useOrdersStore.getState().ids;
    const oldest = before[before.length - 1];
    useOrdersStore.getState().upsert({
      ...order(oldest),
      status: "DELIVERED",
      updatedAt: "2026-10-02T00:00:00.000Z",
    } as any);
    const state = useOrdersStore.getState();
    expect(state.ids).toEqual(before);
    expect(state.byId[oldest]).toBeDefined();
  });
});
