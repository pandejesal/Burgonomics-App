// @vitest-environment jsdom
/**
 * CartRepository must never delete an applied promo on an auth session hiccup
 * (AUTH_REQUIRED, non-retryable at transport) or throttling (HTTP 429), and
 * must surface NO "coupon is no longer valid / removed" message for them —
 * neither in basket-mutation refresh (refreshPromoForBasket) nor in
 * validateCart. Genuine coupon death still removes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CartLine } from "@/features/cart/models";

const offers = vi.hoisted(() => ({ apply: vi.fn(), remove: vi.fn() }));
vi.mock("@/features/offers/repositories/OfferRepository", () => ({ offerRepository: offers }));

function line(partial: Partial<CartLine> = {}): CartLine {
  return {
    lineId: "l1",
    productId: "prod_1",
    storeId: "store_1",
    name: "Smash Burger",
    unitPrice: 250,
    quantity: 1,
    modifiers: [],
    availability: "available",
    ...partial,
  };
}

interface Loaded {
  useCartStore: typeof import("@/features/cart/state/cartStore").useCartStore;
  useStoreSelection: typeof import("@/features/stores/state/storeStore").useStoreSelection;
  cartRepository: typeof import("./CartRepository").cartRepository;
}

async function seed(): Promise<Loaded> {
  vi.resetModules();
  const { useCartStore } = await import("@/features/cart/state/cartStore");
  const { useStoreSelection } = await import("@/features/stores/state/storeStore");
  const { cartRepository } = await import("./CartRepository");
  useCartStore.setState({
    lines: [line()],
    storeId: "store_1",
    promo: { code: "SAVE10", offerId: "SAVE10", discount: 50 },
    priceLockExpiresAt: Date.now() + 60_000,
    basketEpoch: 1,
  } as never);
  useStoreSelection.getState().setFulfillment("takeaway");
  return { useCartStore, useStoreSelection, cartRepository };
}

describe("CartRepository keeps promo on AUTH_REQUIRED and HTTP 429", () => {
  beforeEach(() => {
    offers.apply.mockReset();
    offers.remove.mockReset();
    window.localStorage.clear();
  });

  afterEach(() => {
    window.localStorage.clear();
  });

  it("validateCart keeps promo on non-retryable AUTH_REQUIRED with no invalid-coupon message", async () => {
    const { useCartStore, cartRepository } = await seed();
    offers.apply.mockResolvedValue({
      success: false,
      error: {
        code: "AUTH_REQUIRED",
        message: "Your session expired. Please sign in again to use offers.",
        retryable: false,
      },
    });

    const res = await cartRepository.validateCart();

    expect(useCartStore.getState().promo?.code).toBe("SAVE10");
    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.data.valid).toBe(false);
      const text = res.data.issues.map((i) => i.message).join(" ");
      expect(text).not.toMatch(/no longer valid|was removed/i);
      expect(text).toMatch(/sign in again/i);
    }
  });

  it("validateCart keeps promo on HTTP 429 (statusCode) even if marked non-retryable", async () => {
    const { useCartStore, cartRepository } = await seed();
    offers.apply.mockResolvedValue({
      success: false,
      error: {
        code: "COUPON_REJECTED",
        message: "Too many requests",
        retryable: false,
        statusCode: 429,
      },
    });

    const res = await cartRepository.validateCart();

    expect(useCartStore.getState().promo?.code).toBe("SAVE10");
    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.data.valid).toBe(false);
      expect(res.data.issues.map((i) => i.message).join(" ")).not.toMatch(
        /no longer valid|removed/i,
      );
    }
  });

  it("validateCart keeps promo on retryable 503 COUPON_USAGE_UNAVAILABLE", async () => {
    const { useCartStore, cartRepository } = await seed();
    offers.apply.mockResolvedValue({
      success: false,
      error: {
        code: "COUPON_USAGE_UNAVAILABLE",
        message: "Coupon service unavailable",
        retryable: true,
      },
    });

    await cartRepository.validateCart();

    expect(useCartStore.getState().promo?.code).toBe("SAVE10");
  });

  it("refreshPromoForBasket (basket edit) silently keeps promo on AUTH_REQUIRED", async () => {
    const { useCartStore, cartRepository } = await seed();
    offers.apply.mockResolvedValue({
      success: false,
      error: {
        code: "AUTH_REQUIRED",
        message: "Your session expired. Please sign in again to use offers.",
        retryable: false,
      },
    });

    await cartRepository.updateQuantity("l1", 2);

    expect(useCartStore.getState().promo?.code).toBe("SAVE10");
  });

  it("refreshPromoForBasket (basket edit) silently keeps promo on HTTP 429", async () => {
    const { useCartStore, cartRepository } = await seed();
    offers.apply.mockResolvedValue({
      success: false,
      error: {
        code: "RATE_LIMITED",
        message: "Too many requests",
        retryable: false,
        statusCode: 429,
      },
    });

    await cartRepository.updateQuantity("l1", 2);

    expect(useCartStore.getState().promo?.code).toBe("SAVE10");
  });

  it("still removes a genuinely expired coupon on validateCart (control)", async () => {
    const { useCartStore, cartRepository } = await seed();
    offers.apply.mockResolvedValue({
      success: false,
      error: { code: "COUPON_EXPIRED", message: "Expired", retryable: false },
    });

    const res = await cartRepository.validateCart();
    expect(useCartStore.getState().promo).toBeNull();
    if (res.success) {
      expect(res.data.issues.map((i) => i.message).join(" ")).toMatch(/no longer valid/i);
    }
  });

  it("still removes a genuinely expired coupon on basket edit refresh (control)", async () => {
    const { useCartStore, cartRepository } = await seed();
    offers.apply.mockResolvedValue({
      success: false,
      error: { code: "COUPON_EXPIRED", message: "Expired", retryable: false },
    });

    await cartRepository.updateQuantity("l1", 3);

    expect(useCartStore.getState().promo).toBeNull();
  });
});
