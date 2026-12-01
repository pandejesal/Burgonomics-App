// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Mount-time reprice (audit 2026-12-01 §3), at the repository seam.
 *
 * `CartRepository.addItem` persists the caller's `unitPrice` — the cart is a
 * device-local store, so a hand-edited or stale `burg.cart` can carry any
 * number. `validateAndRefreshPriceLock` (called on cart/checkout mount) must
 * replace that estimate with the live catalogue price, and every subsequent
 * total must be computed from the verified figure.
 *
 * The import graph (Firebase config, pricing engine) is heavy in jsdom, so the
 * first case carries an explicit timeout rather than a relaxed assertion.
 */

const menu = vi.hoisted(() => ({ listProducts: vi.fn() }));
vi.mock("@/features/menu/repositories/MenuRepository", () => ({ menuRepository: menu }));

describe("cart mount-time price re-check", () => {
  beforeEach(() => {
    vi.resetModules();
    menu.listProducts.mockReset();
    window.localStorage.clear();
  });

  afterEach(() => {
    window.localStorage.clear();
  });

  it(
    "replaces a caller-supplied ₹1 line with the catalogue price before totals",
    async () => {
      const { useCartStore } = await import("@/features/cart/state/cartStore");
      const { cartRepository } = await import("./CartRepository");

      useCartStore.getState().addLine({
        lineId: "line_stale",
        productId: "prod_1",
        storeId: "store_1",
        name: "Smash Burger",
        unitPrice: 1,
        quantity: 1,
        modifiers: [],
        availability: "available",
      });

      // The estimate is what a tampered/stale burg.cart can hold.
      expect(useCartStore.getState().lines[0]?.unitPrice).toBe(1);

      menu.listProducts.mockResolvedValue({
        success: true,
        data: {
          items: [
            {
              id: "prod_1",
              name: "Smash Burger",
              price: 199,
              inStock: true,
              categoryId: "cat_burgers",
              veg: true,
              badges: [],
              tags: [],
            },
          ],
          page: 1,
          pageSize: 1000,
          total: 1,
        },
      });

      const refresh = await cartRepository.validateAndRefreshPriceLock();

      expect(refresh.success).toBe(true);
      if (refresh.success) {
        expect(refresh.data.revalidated).toBe(true);
      }
      expect(useCartStore.getState().lines[0]?.unitPrice).toBe(199);

      const totals = await cartRepository.calculateTotals();
      expect(totals.success).toBe(true);
      if (totals.success) {
        expect(totals.data.subtotal).toBe(199);
      }
    },
    30_000,
  );

  it("marks a line unavailable when the live menu no longer has it", async () => {
    const { useCartStore } = await import("@/features/cart/state/cartStore");
    const { cartRepository } = await import("./CartRepository");

    useCartStore.getState().addLine({
      lineId: "line_gone",
      productId: "prod_gone",
      storeId: "store_1",
      name: "Removed Burger",
      unitPrice: 1,
      quantity: 1,
      modifiers: [],
      availability: "available",
    });

    menu.listProducts.mockResolvedValue({
      success: true,
      data: { items: [], page: 1, pageSize: 1000, total: 0 },
    });

    await cartRepository.validateAndRefreshPriceLock();

    expect(useCartStore.getState().lines[0]?.availability).toBe("unavailable");
  });
});
