/**
 * Regression coverage for the cart defect sweep:
 *  - price lock: a merge-add or a scoped revalidation must not extend the
 *    cart-wide lock over prices nobody re-checked;
 *  - fulfillment null: totals/promo/validation fail closed instead of
 *    silently defaulting to delivery;
 *  - stale totals: a checkout-fees quote priced for another fulfillment,
 *    another store, or already expired must not price this basket;
 *  - promo requote: switching fulfillment re-quotes the coupon, and a quote
 *    resolved after the switch cannot commit;
 *  - guest isolation: quantity/notes mutations stamp authorship like
 *    add/remove do, so a setState-seeded cart cannot keep an unknown author.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/features/offers/repositories/OfferRepository", () => ({
  offerRepository: { apply: vi.fn(), remove: vi.fn() },
}));

import { offerRepository } from "@/features/offers/repositories/OfferRepository";
import { cartRepository } from "@/features/cart/repositories/CartRepository";
import { useCartStore } from "@/features/cart/state/cartStore";
import { useStoreSelection } from "@/features/stores/state/storeStore";
import { useCheckoutStore } from "@/features/checkout/state/checkoutStore";
import type { CartLine } from "@/features/cart/models";
import type { Product } from "@/features/menu/models";

const applyMock = vi.mocked(offerRepository.apply);

function line(lineId: string, quantity = 1, unitPrice = 100, productId = "prod_1"): CartLine {
  return {
    lineId,
    productId,
    storeId: "s1",
    name: "Smashed Burger",
    unitPrice,
    price: unitPrice,
    quantity,
    modifiers: [],
    availability: "available",
  };
}

function seed(lines: CartLine[], extra: Partial<ReturnType<typeof useCartStore.getState>> = {}) {
  useCartStore.setState({
    lines,
    storeId: lines.length ? "s1" : null,
    promo: null,
    authoringUid: null,
    priceLockExpiresAt: Date.now() + 60_000,
    status: lines.length ? "ready" : "empty",
    error: null,
    ...extra,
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

const product = (id: string, price: number): Product =>
  ({ id, name: "Smashed Burger", price, inStock: true }) as unknown as Product;

beforeEach(() => {
  useCartStore.getState().clear();
  useStoreSelection.setState({ fulfillment: "delivery", activeStore: null });
  useCheckoutStore.setState({ checkoutFees: { status: "idle" } });
  applyMock.mockReset();
});

describe("price lock — unverified prices must not gain a fresh lock", () => {
  it("a scoped revalidation of one line does not renew the cart-wide lock", () => {
    seed([line("l1"), line("l2", 1, 100, "prod_2")], { priceLockExpiresAt: 1000 });

    const res = useCartStore
      .getState()
      .revalidateWithProducts([product("prod_1", 100)], { lineIds: ["l1"] });

    expect(res.changed).toBe(false);
    // Untouched line l2 was never verified by this read: old expired lock stays.
    expect(useCartStore.getState().priceLockExpiresAt).toBe(1000);
    expect(useCartStore.getState().lines[1]).toMatchObject({ productId: "prod_2" });
  });

  it("a full revalidation still renews the lock", () => {
    seed([line("l1")], { priceLockExpiresAt: 1000 });

    useCartStore.getState().revalidateWithProducts([product("prod_1", 100)]);

    expect(useCartStore.getState().priceLockExpiresAt).toBeGreaterThan(Date.now());
  });

  it("merging into an existing line does not extend its lock", () => {
    seed([line("l1")], { priceLockExpiresAt: 1000 });

    useCartStore.getState().addLine(line("l_new"));

    expect(useCartStore.getState().lines).toHaveLength(1);
    expect(useCartStore.getState().lines[0].quantity).toBe(2);
    expect(useCartStore.getState().priceLockExpiresAt).toBe(1000);
  });

  it("renewPriceLock is a no-op on an empty cart", () => {
    seed([], { priceLockExpiresAt: null });

    useCartStore.getState().renewPriceLock();

    expect(useCartStore.getState().priceLockExpiresAt).toBeNull();
  });
});

describe("guest isolation — every mutation stamps authorship", () => {
  it("updateQuantity stamps an explicit author on a setState-seeded cart", () => {
    seed([line("l1")], { authoringUid: undefined });

    useCartStore.getState().updateQuantity("l1", 3);

    expect(useCartStore.getState().authoringUid).not.toBeUndefined();
    expect(useCartStore.getState().lines[0].quantity).toBe(3);
  });

  it("updateNotes stamps an explicit author on a setState-seeded cart", () => {
    seed([line("l1")], { authoringUid: undefined });

    useCartStore.getState().updateNotes("l1", "less spicy");

    expect(useCartStore.getState().authoringUid).not.toBeUndefined();
  });
});

describe("fulfillment null — fail closed, never silently delivery", () => {
  beforeEach(() => {
    useStoreSelection.setState({ fulfillment: null });
  });

  it("calculateTotals refuses to price the basket", async () => {
    seed([line("l1")]);

    const res = await cartRepository.calculateTotals();

    expect(res.success).toBe(false);
    if (!res.success) expect(res.error.code).toBe("FULFILLMENT_REQUIRED");
  });

  it("applyPromo does not call the server without a fulfillment context", async () => {
    seed([line("l1")]);

    const res = await cartRepository.applyPromo("SAVE10");

    expect(res.success).toBe(false);
    expect(applyMock).not.toHaveBeenCalled();
    expect(useCartStore.getState().promo).toBeNull();
  });

  it("validateCart blocks checkout and does not apply the delivery minimum", async () => {
    seed([line("l1")]);

    const res = await cartRepository.validateCart();

    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.data.valid).toBe(false);
      expect(res.data.issues.map((i) => i.message).join(" ")).toMatch(/delivery, takeaway/i);
    }
  });
});

describe("stale totals — another context's fee quote must not price this basket", () => {
  it("ignores packaging quoted for takeaway when fulfillment is delivery", async () => {
    seed([line("l1")]);
    useCheckoutStore.setState({
      checkoutFees: {
        status: "ready",
        orderType: "takeaway",
        packagingFee: 25,
        deliveryFee: 0,
        deliveryQuoteId: null,
        provider: null,
        expiresAt: null,
        storeId: "s1",
      },
    });

    const res = await cartRepository.calculateTotals();

    expect(res.success).toBe(true);
    if (res.success) expect(res.data.packingFee).toBe(0);
  });

  it("ignores an expired delivery quote (fee and packaging)", async () => {
    seed([line("l1")]);
    useCheckoutStore.setState({
      checkoutFees: {
        status: "ready",
        orderType: "delivery",
        packagingFee: 15,
        deliveryFee: 57,
        deliveryQuoteId: "q_old",
        provider: "borzo",
        expiresAt: Date.now() - 1000,
        storeId: "s1",
      },
    });

    const res = await cartRepository.calculateTotals();

    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.data.deliveryFee).toBe(0);
      expect(res.data.packingFee).toBe(0);
    }
  });

  it("ignores a quote recorded for a different store", async () => {
    seed([line("l1")]);
    useCheckoutStore.setState({
      checkoutFees: {
        status: "ready",
        orderType: "delivery",
        packagingFee: 15,
        deliveryFee: 57,
        deliveryQuoteId: "q_other",
        provider: "borzo",
        expiresAt: Date.now() + 60_000,
        storeId: "some_other_store",
      },
    });

    const res = await cartRepository.calculateTotals();

    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.data.deliveryFee).toBe(0);
      expect(res.data.packingFee).toBe(0);
    }
  });

  it("still uses a matching, unexpired quote", async () => {
    seed([line("l1")]);
    useCheckoutStore.setState({
      checkoutFees: {
        status: "ready",
        orderType: "delivery",
        packagingFee: 15,
        deliveryFee: 57,
        deliveryQuoteId: "q_live",
        provider: "borzo",
        expiresAt: Date.now() + 60_000,
        storeId: "s1",
      },
    });

    const res = await cartRepository.calculateTotals();

    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.data.deliveryFee).toBe(57);
      expect(res.data.packingFee).toBe(15);
    }
  });

  it("uses an unserviceable delivery packaging figure only for delivery, never dine-in/takeaway", async () => {
    seed([line("l1", 1, 350)]);
    useCheckoutStore.setState({
      checkoutFees: {
        status: "unserviceable",
        packagingFee: 20,
        reason: "out_of_zone",
        message: "Delivery is not serviceable at this address.",
      },
    });
    useStoreSelection.setState({ fulfillment: "dinein" });
    const dineIn = await cartRepository.calculateTotals();
    expect(dineIn.success).toBe(true);
    if (dineIn.success) {
      expect(dineIn.data.packingFee).toBe(0);
      expect(dineIn.data.grandTotal).toBe(367.5);
    }

    useStoreSelection.setState({ fulfillment: "takeaway" });
    const takeaway = await cartRepository.calculateTotals();
    expect(takeaway.success).toBe(true);
    if (takeaway.success) {
      expect(takeaway.data.packingFee).toBe(0);
      expect(takeaway.data.grandTotal).toBe(367.5);
    }

    useStoreSelection.setState({ fulfillment: "delivery" });
    const delivery = await cartRepository.calculateTotals();
    expect(delivery.success).toBe(true);
    if (delivery.success) {
      expect(delivery.data.packingFee).toBe(20);
      expect(delivery.data.grandTotal).toBe(388.5);
    }
  });

  it("does not leak an unserviceable delivery packaging fee across outlets", async () => {
    seed([line("l1", 1, 350)]);
    useStoreSelection.setState({
      fulfillment: "delivery",
      activeStore: { id: "s2", name: "Store 2" } as any,
    });
    useCartStore.setState({ storeId: "s2" });
    useCheckoutStore.setState({
      checkoutFees: {
        status: "unserviceable",
        packagingFee: 20,
        reason: "out_of_zone",
        message: "Delivery is not serviceable at this address.",
        storeId: "s1",
      },
    });
    const otherStore = await cartRepository.calculateTotals();
    expect(otherStore.success).toBe(true);
    if (otherStore.success) {
      expect(otherStore.data.packingFee).toBe(0);
      expect(otherStore.data.grandTotal).toBe(367.5);
    }

    useStoreSelection.setState({ activeStore: { id: "s1", name: "Store 1" } as any });
    useCartStore.setState({ storeId: "s1" });
    const sameStore = await cartRepository.calculateTotals();
    expect(sameStore.success).toBe(true);
    if (sameStore.success) {
      expect(sameStore.data.packingFee).toBe(20);
      expect(sameStore.data.grandTotal).toBe(388.5);
    }
  });

  it("prices delivery from the quote's outlet threshold, so the delivery row and To Pay agree", async () => {
    seed([line("l1", 1, 350)]);
    useCheckoutStore.setState({
      checkoutFees: {
        status: "ready",
        orderType: "delivery",
        packagingFee: 15,
        deliveryFee: 57,
        // Rs.499 outlet: the Rs.350 basket is above the old Rs.300 default
        // but must still be charged.
        freeDeliveryThresholdPaise: 49_900,
        deliveryQuoteId: "q_499",
        provider: "borzo",
        expiresAt: Date.now() + 60_000,
        storeId: "s1",
      },
    });

    const res = await cartRepository.calculateTotals();

    expect(res.success).toBe(true);
    if (res.success) {
      // The checkout Delivery Fee row renders `deliveryFee`; "To Pay" renders
      // `grandTotal`. Both come from this one calculation.
      expect(res.data.deliveryFee).toBe(57);
      // 350 + 17.50 food GST + 15 packaging + 0.75 packaging GST + 57 delivery.
      expect(res.data.grandTotal).toBe(440.25);
    }
  });

  it("waives delivery at the quote's threshold in both the row and To Pay", async () => {
    seed([line("l1", 1, 500)]);
    useCheckoutStore.setState({
      checkoutFees: {
        status: "ready",
        orderType: "delivery",
        packagingFee: 15,
        deliveryFee: 57,
        freeDeliveryThresholdPaise: 49_900,
        deliveryQuoteId: "q_499_free",
        provider: "borzo",
        expiresAt: Date.now() + 60_000,
        storeId: "s1",
      },
    });

    const res = await cartRepository.calculateTotals();

    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.data.deliveryFee).toBe(0);
      // 500 + 25 food GST + 15 packaging + 0.75 packaging GST.
      expect(res.data.grandTotal).toBe(540.75);
    }
  });

  it("keeps Rs.300 only for a legacy quote with no threshold", async () => {
    seed([line("l1", 1, 350)]);
    useCheckoutStore.setState({
      checkoutFees: {
        status: "ready",
        orderType: "delivery",
        packagingFee: 15,
        deliveryFee: 57,
        deliveryQuoteId: "q_legacy",
        provider: "borzo",
        expiresAt: Date.now() + 60_000,
        storeId: "s1",
      },
    });

    const res = await cartRepository.calculateTotals();

    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.data.deliveryFee).toBe(0);
      // 350 + 17.50 food GST + 15 packaging + 0.75 packaging GST.
      expect(res.data.grandTotal).toBe(383.25);
    }
  });
});

describe("promo requote on a fulfillment change", () => {
  it("setFulfillment re-quotes the applied coupon for the new context", async () => {
    seed([line("l1", 2)], {
      promo: { offerId: "SAVE150", code: "SAVE150", discount: 150 },
    });
    applyMock.mockResolvedValue(okQuote("SAVE150", 80));

    await cartRepository.setFulfillment("takeaway");

    expect(applyMock).toHaveBeenCalledTimes(1);
    // W11-R1-F6: the coupon quote transport carries no fulfillment field
    // (couponQuoteSchema accepts code/branchId/storeId/items only), so the
    // re-quote is fenced locally but never sends an ignored field.
    expect(applyMock.mock.calls[0][0]).toMatchObject({
      code: "SAVE150",
      offerId: "SAVE150",
      storeId: "s1",
    });
    expect(applyMock.mock.calls[0][0]).not.toHaveProperty("fulfillment");
    expect(useCartStore.getState().promo?.discount).toBe(80);
  });

  it("a quote resolving after a fulfillment switch does not commit", async () => {
    seed([line("l1")]);
    let resolveQuote!: (v: ReturnType<typeof okQuote>) => void;
    applyMock.mockImplementationOnce(
      () => new Promise((resolve) => (resolveQuote = resolve)) as never,
    );

    const pending = cartRepository.applyPromo("LATE10");
    useStoreSelection.setState({ fulfillment: "takeaway" });
    resolveQuote(okQuote("LATE10", 50));
    const res = await pending;

    expect(res.success).toBe(false);
    expect(useCartStore.getState().promo).toBeNull();
  });
});
