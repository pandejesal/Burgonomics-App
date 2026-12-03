/**
 * Money-honesty: a promo discount must never outlive the basket it was quoted
 * for, and the displayed discount must never exceed the basket subtotal.
 *
 * (a) Quote a coupon at 2x Rs.100, drop to 1x Rs.100 → the promo is re-quoted
 *     (or cleared) and the displayed discount is <= Rs.100.
 * (b) A hand-edited persisted promo with an absurd discount cannot render a
 *     discount above the subtotal.
 * (c) A still-valid coupon survives a quantity increase with its updated
 *     (larger) discount when re-quote is wired.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/features/offers/repositories/OfferRepository", () => ({
  offerRepository: { apply: vi.fn(), remove: vi.fn() },
}));

import { offerRepository } from "@/features/offers/repositories/OfferRepository";
import { cartRepository } from "@/features/cart/repositories/CartRepository";
import { useCartStore } from "@/features/cart/state/cartStore";
import type { CartLine } from "@/features/cart/models";

const applyMock = vi.mocked(offerRepository.apply);

function line(lineId: string, quantity: number, unitPrice = 100): CartLine {
  return {
    lineId,
    productId: "prod_burger",
    storeId: "s1",
    name: "Smashed Burger",
    unitPrice,
    price: unitPrice,
    quantity,
    modifiers: [],
    availability: "available",
  };
}

function seed(lines: CartLine[], promo: { code: string; discount: number } | null) {
  useCartStore.setState({
    lines,
    storeId: lines.length ? "s1" : null,
    promo: promo ? { offerId: promo.code, code: promo.code, discount: promo.discount } : null,
    status: lines.length ? "ready" : "empty",
    error: null,
  });
}

const okQuote = (code: string, discount: number) => ({
  success: true as const,
  data: {
    offerId: code,
    code,
    title: code,
    discount,
    savingsLabel: `You saved ₹${discount}`,
    type: "coupon" as const,
  },
});

describe("promo honesty — stale discounts cannot survive a basket change", () => {
  beforeEach(() => {
    useCartStore.getState().clear();
    applyMock.mockReset();
  });

  it("(a) dropping from 2x to 1x re-quotes the coupon and caps the display at the new subtotal", async () => {
    seed([line("l1", 2)], { code: "SAVE150", discount: 150 });
    // Server prices the smaller basket at Rs.80 off.
    applyMock.mockResolvedValue(okQuote("SAVE150", 80));

    await cartRepository.updateQuantity("l1", 1);

    expect(applyMock).toHaveBeenCalledTimes(1);
    const promo = useCartStore.getState().promo;
    expect(promo?.discount).toBe(80);
    const totals = await cartRepository.calculateTotals();
    expect(totals.success).toBe(true);
    if (totals.success) {
      expect(totals.data.subtotal).toBe(100);
      expect(totals.data.promoDiscount).toBeLessThanOrEqual(100);
      expect(totals.data.promoDiscount).toBe(80);
    }
  });

  it("(a2) a coupon that no longer fits the smaller basket is cleared, not trusted", async () => {
    seed([line("l1", 2)], { code: "BIGSAVE", discount: 150 });
    applyMock.mockResolvedValue({
      success: false,
      error: {
        code: "MIN_ORDER_NOT_MET",
        message: "Add items worth Rs.50 more to use this coupon.",
        retryable: false,
      },
    });

    await cartRepository.updateQuantity("l1", 1);

    expect(applyMock).toHaveBeenCalledTimes(1);
    expect(useCartStore.getState().promo).toBeNull();
  });

  it("(b) a hand-edited persisted promo cannot render a discount above the subtotal", async () => {
    seed([line("l1", 1)], { code: "HACK", discount: 99999 });

    const totals = await cartRepository.calculateTotals();

    expect(totals.success).toBe(true);
    if (totals.success) {
      expect(totals.data.subtotal).toBe(100);
      expect(totals.data.promoDiscount).toBeLessThanOrEqual(totals.data.subtotal);
      expect(totals.data.grandTotal).toBeGreaterThanOrEqual(0);
    }
  });

  it("(c) a still-valid coupon survives a quantity increase with its updated discount", async () => {
    seed([line("l1", 1)], { code: "SAVE10", discount: 10 });
    applyMock.mockResolvedValue(okQuote("SAVE10", 20));

    await cartRepository.updateQuantity("l1", 2);

    expect(applyMock).toHaveBeenCalledTimes(1);
    const promo = useCartStore.getState().promo;
    expect(promo?.code).toBe("SAVE10");
    expect(promo?.discount).toBe(20);
    const totals = await cartRepository.calculateTotals();
    expect(totals.success).toBe(true);
    if (totals.success) {
      expect(totals.data.subtotal).toBe(200);
      expect(totals.data.promoDiscount).toBeLessThanOrEqual(200);
    }
  });

  it("removing the last line clears the promo with the basket", async () => {
    seed([line("l1", 2)], { code: "SAVE150", discount: 150 });

    await cartRepository.removeItem("l1");

    // Empty basket: no re-quote needed — the store itself drops the promo.
    expect(applyMock).not.toHaveBeenCalled();
    expect(useCartStore.getState().lines).toHaveLength(0);
    expect(useCartStore.getState().promo).toBeNull();
  });

  it("a retryable failure on a non-empty basket keeps the existing coupon", async () => {
    seed([line("l1", 2), line("l2", 1)], { code: "SAVE150", discount: 150 });
    applyMock.mockResolvedValue({
      success: false,
      error: {
        code: "COUPON_CHECK_UNAVAILABLE",
        message: "We couldn't check that coupon just now — please try again.",
        retryable: true,
      },
    });

    await cartRepository.removeItem("l2");

    expect(applyMock).toHaveBeenCalledTimes(1);
    expect(useCartStore.getState().promo?.code).toBe("SAVE150");
    expect(useCartStore.getState().promo?.discount).toBe(150);
  });
});
