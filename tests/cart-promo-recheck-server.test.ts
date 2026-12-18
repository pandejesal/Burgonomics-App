/**
 * W8-R1-F7 — the live contract of `CartRepository.validateCart()`'s promo
 * recheck, replacing the `describe.skip` suite (`tests/cart-validate-promo-server
 * .test.ts`) that pinned the pre-scope internals.
 *
 * Current contract: the SERVER prices the cart, so the recheck must send the
 * cart LINES (not a local subtotal). A fresh quote updates the stored discount;
 * a definitive refusal clears the coupon and says so; an unreachable authority
 * keeps the coupon and blocks checkout instead of deleting a real discount.
 *
 * `@vitest-environment jsdom` because the cart store persists to localStorage.
 */
// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const menu = vi.hoisted(() => ({ listProducts: vi.fn() }));
const offers = vi.hoisted(() => ({ apply: vi.fn(), remove: vi.fn() }));

vi.mock("../src/features/menu/repositories/MenuRepository", () => ({
  menuRepository: { listProducts: menu.listProducts },
}));
vi.mock("../src/features/offers/repositories/OfferRepository", () => ({
  offerRepository: offers,
}));

import { useCartStore } from "../src/features/cart/state/cartStore";
import { cartRepository } from "../src/features/cart/repositories/CartRepository";
import { useStoreSelection } from "../src/features/stores/state/storeStore";
import type { CartLine } from "../src/features/cart/models";

const line = (productId: string, name: string, unitPrice = 199): CartLine => ({
  lineId: `line_${productId}`,
  productId,
  storeId: "store_demo",
  name,
  unitPrice,
  price: unitPrice,
  quantity: 2,
  modifiers: [],
  availability: "available",
});

const PROMO = {
  offerId: "SAVE50",
  code: "SAVE50",
  description: "₹50 off",
  discount: 50,
  savingsLabel: "You saved ₹50",
  type: "coupon" as const,
};

const serverPromo = (patch: Partial<typeof PROMO> = {}) => ({
  ...PROMO,
  ...patch,
});

beforeEach(() => {
  menu.listProducts.mockReset();
  offers.apply.mockReset();
  useCartStore.getState().reset("store_demo");
  useCartStore.getState().addLine(line("p1", "Hero Burger"));
  useCartStore.getState().setPromo({ ...PROMO });
  // A fresh lock means no menu refresh first: this suite is about the promo
  // recheck alone.
  useCartStore.setState({ priceLockExpiresAt: Date.now() + 60_000 });
  useStoreSelection.setState({ fulfillment: "takeaway" });
});

describe("CartRepository.validateCart — promo recheck goes to the server", () => {
  it("sends the cart LINES, not a local subtotal", async () => {
    offers.apply.mockResolvedValueOnce({ success: true, data: serverPromo() });

    const res = await cartRepository.validateCart();

    expect(res.success).toBe(true);
    expect(offers.apply).toHaveBeenCalledTimes(1);
    const argument = offers.apply.mock.calls[0][0] as Record<string, unknown>;
    expect(argument.lines).toEqual([{ productId: "p1", quantity: 2, price: 199 }]);
    expect(argument.subtotal).toBeUndefined();
    expect(argument.code).toBe("SAVE50");
    expect(argument.storeId).toBe("store_demo");
    // The quote schema does not accept a fulfillment field; the cart keeps its
    // local mode guard, and the request must not send an ignored property.
    expect(argument).not.toHaveProperty("fulfillment");
    expect(argument).not.toHaveProperty("orderType");
  });

  it("keeps a coupon the server still honours and adopts its discount", async () => {
    offers.apply.mockResolvedValueOnce({ success: true, data: serverPromo({ discount: 40 }) });

    const res = await cartRepository.validateCart();

    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data.valid).toBe(true);
    expect(res.data.issues).toHaveLength(0);
    expect(useCartStore.getState().promo?.code).toBe("SAVE50");
    expect(useCartStore.getState().promo?.discount).toBe(40);
  });

  it("removes the coupon when the server definitively refuses it", async () => {
    offers.apply.mockResolvedValueOnce({
      success: false,
      error: { code: "COUPON_EXPIRED", message: "This coupon has expired.", retryable: false },
    });

    const res = await cartRepository.validateCart();

    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data.valid).toBe(false);
    expect(res.data.issues[0]?.message).toContain("no longer valid");
    expect(useCartStore.getState().promo).toBeNull();
  });

  it("blocks checkout but KEEPS the coupon when the authority is unreachable", async () => {
    offers.apply.mockResolvedValueOnce({
      success: false,
      error: {
        code: "COUPON_CHECK_UNAVAILABLE",
        message: "We couldn't check that coupon just now — please try again.",
        retryable: true,
      },
    });

    const res = await cartRepository.validateCart();

    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data.valid).toBe(false);
    expect(res.data.issues[0]?.message).toMatch(/verify.*coupon|try again/i);
    expect(useCartStore.getState().promo?.code).toBe("SAVE50");
  });

  it("does not re-quote a coupon against an already-invalid basket", async () => {
    // An 86'd line blocks checkout on its own; the server's answer about the
    // coupon would prove nothing and must not clear a good code.
    const state = useCartStore.getState();
    useCartStore.setState({
      lines: state.lines.map((l) => ({ ...l, availability: "unavailable" as const })),
    });

    const res = await cartRepository.validateCart();

    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data.valid).toBe(false);
    expect(offers.apply).not.toHaveBeenCalled();
    expect(useCartStore.getState().promo?.code).toBe("SAVE50");
  });
});
