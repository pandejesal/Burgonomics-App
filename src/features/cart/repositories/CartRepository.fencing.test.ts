// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CartLine } from "@/features/cart/models";

/**
 * Mid-flight fencing regressions in CartRepository:
 *
 * 1. A catalogue fetched for one basket/store must never be applied to a
 *    different basket that replaced it while the fetch was in flight —
 *    the refresh must fail closed as "unverified" instead of repricing or
 *    86-ing the new basket from the old store's menu.
 * 2. A promo quoted for one fulfillment must not commit after the customer
 *    switches fulfillment while the server is answering (the fingerprint
 *    that fences quotes did not include fulfillment, and switching it does
 *    not bump basketEpoch).
 * 3. validateCart must not re-quote the promo against an already-invalid
 *    basket: the server's refusal there may be about the item, not the
 *    coupon, yet it cleared a good promo and hid the real issue.
 */

const menu = vi.hoisted(() => ({ listProducts: vi.fn() }));
const offers = vi.hoisted(() => ({ apply: vi.fn(), remove: vi.fn() }));
vi.mock("@/features/menu/repositories/MenuRepository", () => ({ menuRepository: menu }));
vi.mock("@/features/offers/repositories/OfferRepository", () => ({ offerRepository: offers }));

function line(partial: Partial<CartLine>): CartLine {
  return {
    lineId: "l1",
    productId: "prod_1",
    storeId: "store_1",
    name: "Smash Burger",
    unitPrice: 100,
    quantity: 1,
    modifiers: [],
    availability: "available",
    ...partial,
  };
}

const okQuote = (discount: number) => ({
  success: true as const,
  data: {
    offerId: "SAVE10",
    code: "SAVE10",
    title: "SAVE10",
    discount,
    savingsLabel: `You saved ₹${discount}`,
    type: "coupon" as const,
  },
});

interface Loaded {
  useCartStore: typeof import("@/features/cart/state/cartStore").useCartStore;
  useStoreSelection: typeof import("@/features/stores/state/storeStore").useStoreSelection;
  cartRepository: typeof import("./CartRepository").cartRepository;
}

async function load(): Promise<Loaded> {
  vi.resetModules();
  const { useCartStore } = await import("@/features/cart/state/cartStore");
  const { useStoreSelection } = await import("@/features/stores/state/storeStore");
  const { cartRepository } = await import("./CartRepository");
  return { useCartStore, useStoreSelection, cartRepository };
}

describe("CartRepository mid-flight fencing", () => {
  beforeEach(() => {
    menu.listProducts.mockReset();
    offers.apply.mockReset();
    offers.remove.mockReset();
    window.localStorage.clear();
  });

  afterEach(() => {
    window.localStorage.clear();
  });

  it("fails closed and leaves a switched basket untouched when the catalogue lands late", async () => {
    const { useCartStore, cartRepository } = await load();
    useCartStore.setState({
      lines: [line({ unitPrice: 1 })],
      storeId: "store_1",
      promo: null,
      priceLockExpiresAt: Date.now() - 1_000, // expired → validateCart refreshes
      basketEpoch: 1,
    });

    let resolveMenu: (v: unknown) => void = () => undefined;
    menu.listProducts.mockImplementation(
      () =>
        new Promise((res) => {
          resolveMenu = res;
        }),
    );

    const pending = cartRepository.validateCart();
    // Wait until the catalogue request is actually in flight (the repository
    // dynamically imports MenuRepository first), then switch baskets.
    await vi.waitFor(() => {
      expect(menu.listProducts).toHaveBeenCalledTimes(1);
    });

    // Basket replaced (store switch) while the store_1 catalogue is in flight.
    useCartStore.getState().reset("store_2");
    useCartStore
      .getState()
      .addLine(line({ lineId: "l2", productId: "prod_2", storeId: "store_2", unitPrice: 555 }));

    resolveMenu({
      success: true,
      data: {
        items: [{ id: "prod_1", name: "Smash Burger", price: 199, inStock: true }],
        page: 1,
        pageSize: 1000,
        total: 1,
      },
    });

    const validation = await pending;
    expect(validation.success).toBe(true);
    if (validation.success) {
      expect(validation.data.valid).toBe(false);
      expect(validation.data.issues[0]?.message).toMatch(/couldn't verify item availability/i);
    }
    // The new basket was NOT judged against store_1's menu.
    const newLine = useCartStore.getState().lines[0];
    expect(newLine?.unitPrice).toBe(555);
    expect(newLine?.availability).toBe("available");
  }, 30_000);

  it("does not commit a promo quote after fulfillment switches mid-flight", async () => {
    const { useCartStore, useStoreSelection, cartRepository } = await load();
    useCartStore.setState({
      lines: [line({})],
      storeId: "store_1",
      promo: null,
      priceLockExpiresAt: Date.now() + 60_000,
      basketEpoch: 1,
    });
    useStoreSelection.getState().setFulfillment("delivery");

    let resolveOffer: (v: unknown) => void = () => undefined;
    offers.apply.mockImplementation(
      () =>
        new Promise((res) => {
          resolveOffer = res;
        }),
    );

    const pending = cartRepository.applyPromo("SAVE10");
    useStoreSelection.getState().setFulfillment("takeaway");
    resolveOffer(okQuote(10));

    const res = await pending;
    expect(res.success).toBe(false);
    expect(useCartStore.getState().promo).toBeNull();
  }, 30_000);

  it("validateCart keeps the real issue and the promo when the basket is already invalid", async () => {
    const { useCartStore, cartRepository } = await load();
    useCartStore.setState({
      lines: [line({ availability: "unavailable", unavailableReason: "86'd" })],
      storeId: "store_1",
      promo: { code: "SAVE10", discount: 10 },
      priceLockExpiresAt: Date.now() + 60_000, // fresh lock → no menu fetch
      basketEpoch: 1,
    });
    offers.apply.mockResolvedValue({
      success: false,
      error: { code: "ITEM_UNAVAILABLE", message: "Item unavailable", retryable: false },
    });

    const validation = await cartRepository.validateCart();

    expect(validation.success).toBe(true);
    if (validation.success) {
      expect(validation.data.valid).toBe(false);
      // The real issue survives (a min_order issue may ride along); no
      // coupon issue replaces it.
      expect(validation.data.issues.map((i) => i.code)).toContain("unavailable");
      expect(validation.data.issues.some((i) => i.message.includes("coupon"))).toBe(false);
    }
    expect(offers.apply).not.toHaveBeenCalled();
    expect(useCartStore.getState().promo?.code).toBe("SAVE10");
  }, 30_000);
});
