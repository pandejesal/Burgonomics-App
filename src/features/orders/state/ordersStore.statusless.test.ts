/** @vitest-environment jsdom */
/**
 * W15-R1-F01: `ordersStore` is a persistence boundary for legacy rows.
 *
 * A status-less order used to make `upsert` throw on `order.status.terminal`,
 * and rows rehydrated on an account change were trusted verbatim, so a
 * persisted doc from before the status shape existed could crash any consumer
 * after the next read. Both paths now resolve the status first.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { useOrdersStore } from "./ordersStore";
import { configureAuthUidSource, scopedStorageKey } from "@/features/auth/utils/scopedPersistence";
import { resolveOrderStatus } from "@/features/orders/utils/paymentState";
import type { Order } from "@/features/orders/models";

function makeOrder(overrides: Record<string, unknown> = {}): Order {
  return {
    id: "ord_store_1",
    shortCode: "BG-S1",
    fulfillment: "delivery",
    store: { id: "s1", name: "Outlet", address: "", area: "", city: "", phone: "" },
    items: [],
    totals: { subtotal: 0, taxes: 0, deliveryFee: 0, grandTotal: 0 },
    payment: { method: "online", label: "Paid", status: "paid" },
    placedAt: new Date().toISOString(),
    ...overrides,
  } as unknown as Order;
}

beforeEach(() => {
  useOrdersStore.getState().clearAll();
  // clearAll persists an empty scope through the middleware; wipe it after so
  // each test starts from genuinely empty storage.
  window.localStorage.clear();
});

describe("ordersStore.upsert with a status-less order", () => {
  it("does not throw and keeps the order active", () => {
    const order = makeOrder();
    useOrdersStore.getState().setActiveOrderId(order.id);

    expect(() => useOrdersStore.getState().upsert(makeOrder({ status: undefined }))).not.toThrow();

    const state = useOrdersStore.getState();
    expect(state.activeOrderId).toBe(order.id);
    // The store keeps the row safe; consumers resolve the honest unknown meta.
    expect(resolveOrderStatus(state.byId[order.id])).toMatchObject({
      code: "UNKNOWN",
      label: "Update in progress",
      kind: "unknown",
      terminal: false,
    });
  });

  it("keeps the order active for a partial meta that resolves non-terminal", () => {
    const order = makeOrder({ status: { label: "Kitchen is on it", kind: "in_progress" } });
    useOrdersStore.getState().setActiveOrderId(order.id);

    useOrdersStore.getState().upsert(order);

    const state = useOrdersStore.getState();
    expect(state.activeOrderId).toBe(order.id);
    expect(resolveOrderStatus(state.byId[order.id])).toMatchObject({
      code: "UNKNOWN",
      label: "Kitchen is on it",
      kind: "in_progress",
      terminal: false,
    });
  });

  it("clears the active order when the resolved status is terminal", () => {
    const order = makeOrder({ status: "DELIVERED" });
    useOrdersStore.getState().setActiveOrderId(order.id);

    useOrdersStore.getState().upsert(order);

    const state = useOrdersStore.getState();
    expect(state.activeOrderId).toBeNull();
    expect(resolveOrderStatus(state.byId[order.id])).toMatchObject({
      code: "DELIVERED",
      kind: "completed",
      terminal: true,
    });
  });

  it("treats a code-only terminal meta as terminal and never regresses it", () => {
    const order = makeOrder({ id: "ord_code_only", status: { code: "DELIVERED" } });
    useOrdersStore.getState().setActiveOrderId(order.id);

    useOrdersStore.getState().upsert(order);
    expect(useOrdersStore.getState().activeOrderId).toBeNull();

    // Older snapshot, no comparable stamps: the terminal guard must hold on
    // the code alone (the object carries no `terminal` boolean).
    useOrdersStore.getState().upsert(makeOrder({ id: "ord_code_only", status: "PREPARING" }));

    const state = useOrdersStore.getState();
    expect(resolveOrderStatus(state.byId.ord_code_only)).toMatchObject({
      code: "DELIVERED",
      kind: "completed",
      terminal: true,
    });
    expect(state.activeOrderId).toBeNull();
  });
});

describe("ordersStore re-scope rehydration", () => {
  it("normalizes persisted rows instead of trusting the stored shape", () => {
    const uid = "uid_store_rehydrate_1";
    const persisted = {
      state: {
        byId: {
          ord_persisted: makeOrder({ id: "ord_persisted", status: undefined }),
          ord_garbage: "not-an-order",
        },
        ids: ["ord_persisted", "ord_garbage", "ord_missing"],
        activeOrderId: "ord_persisted",
      },
      version: 1,
    };
    window.localStorage.setItem(scopedStorageKey("burg.orders", uid), JSON.stringify(persisted));

    configureAuthUidSource({ getUid: () => uid, subscribe: () => () => {} });

    const state = useOrdersStore.getState();
    expect(resolveOrderStatus(state.byId.ord_persisted)).toMatchObject({
      code: "UNKNOWN",
      label: "Update in progress",
      kind: "unknown",
      terminal: false,
    });
    // Non-object rows are dropped; the id list is filtered to what survived.
    expect(state.byId.ord_garbage).toBeUndefined();
    expect(state.ids).toEqual(["ord_persisted"]);
    expect(state.activeOrderId).toBe("ord_persisted");
  });

  it("drops id-less rows and keeps them out of ids/activeOrderId", () => {
    const uid = "uid_store_empty_row";
    const persisted = {
      state: {
        byId: {
          ord_empty: {},
          ord_ok: makeOrder({ id: "ord_ok" }),
        },
        ids: ["ord_empty", "ord_ok"],
        activeOrderId: "ord_empty",
      },
      version: 1,
    };
    window.localStorage.setItem(scopedStorageKey("burg.orders", uid), JSON.stringify(persisted));

    configureAuthUidSource({ getUid: () => uid, subscribe: () => () => {} });

    const state = useOrdersStore.getState();
    // A row with no id used to be trusted under its key and then crashed
    // `order.id.slice` in the history card / track route.
    expect(state.byId.ord_empty).toBeUndefined();
    expect(state.ids).toEqual(["ord_ok"]);
    expect(state.activeOrderId).toBeNull();
  });
});
