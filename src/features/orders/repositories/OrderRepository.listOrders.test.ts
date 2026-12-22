/** @vitest-environment jsdom */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ok } from "@/core/network/http";

vi.mock("@/features/cart/repositories/CartRepository", () => ({
  cartRepository: { calculateTotals: vi.fn() },
}));
vi.mock("@/features/payments/services/onlineDraftService", () => ({
  createOnlineDraftOnServer: vi.fn(),
}));
vi.mock("@/features/orders/services/ordersService", () => ({ ordersService: {} }));
vi.mock("@/features/auth/utils/scopedPersistence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/auth/utils/scopedPersistence")>()),
  currentScopedUid: () => "uid_history",
}));

import { OrderRepository } from "./OrderRepository";
import { useOrdersStore } from "@/features/orders/state/ordersStore";
import type { Order, OrderStatusKind } from "@/features/orders/models";
import type { ApiResult } from "@/core/network/http";
import type { OrderListQuery, OrderListResult } from "@/features/orders/models";

const emptyPage = (): ApiResult<OrderListResult> =>
  ok({ items: [], page: 1, pageSize: 20, total: 0, hasMore: false });

function makeOrder(
  id: string,
  kind: OrderStatusKind,
  placedAt: string,
  grandTotal: number,
  storeName = "Masala Burger Co",
): Order {
  return {
    id,
    shortCode: id.toUpperCase(),
    status: { code: kind, label: kind, kind, terminal: kind !== "upcoming" },
    fulfillment: "takeaway",
    store: { id: "s1", name: storeName, address: "", area: "", city: "", phone: "" },
    items: [],
    totals: { grandTotal },
    payment: { method: "online", label: "Pay Online", status: "pending" },
    placedAt,
  } as unknown as Order;
}

function repositoryReturning(result: ApiResult<OrderListResult>): OrderRepository {
  const service = {
    listOrders: vi.fn(async (_query: OrderListQuery) => result),
  };
  return new OrderRepository(service as never);
}

beforeEach(() => {
  useOrdersStore.getState().clearAll();
  useOrdersStore.getState().upsert(makeOrder("ord_a", "completed", "2026-01-03T10:00:00Z", 300));
  useOrdersStore.getState().upsert(makeOrder("ord_b", "completed", "2026-01-02T10:00:00Z", 100));
  useOrdersStore.getState().upsert(makeOrder("ord_c", "completed", "2026-01-01T10:00:00Z", 200));
  useOrdersStore.getState().upsert(makeOrder("ord_d", "upcoming", "2026-01-04T10:00:00Z", 50));
});

describe("OrderRepository.listOrders — empty server page", () => {
  it("returns the real empty page for a search instead of cached rows", async () => {
    const repository = repositoryReturning(emptyPage());
    const result = await repository.listOrders({ search: "masala", bucket: "past" });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.items).toEqual([]);
    expect(result.data.total).toBe(0);
    expect(result.data.degraded).toBeUndefined();
  });

  it("returns a real empty page when the selected bucket has no matches in cached history", async () => {
    const repository = repositoryReturning(emptyPage());
    const result = await repository.listOrders({ bucket: "cancelled" });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.items).toEqual([]);
    expect(result.data.total).toBe(0);
    expect(result.data.degraded).toBeUndefined();
  });

  it("applies bucket, sort and pagination to the fallback and flags it degraded", async () => {
    const repository = repositoryReturning(emptyPage());
    const result = await repository.listOrders({
      bucket: "past",
      sort: "amount_low",
      page: 2,
      pageSize: 2,
    });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.items.map((o) => o.id)).toEqual(["ord_a"]);
    expect(result.data.page).toBe(2);
    expect(result.data.pageSize).toBe(2);
    expect(result.data.total).toBe(3);
    expect(result.data.hasMore).toBe(false);
    expect(result.data.degraded).toBe(true);
  });
});
