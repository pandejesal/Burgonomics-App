// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * C6 (session 20261129, customer-logic verification, Medium): the delivery
 * minimum must block at `/checkout`, not only at `/payment`.
 *
 * The gate existed only inside `PaymentRepository.validateForPayment()`, which
 * has a single caller: the `/payment` route. The primary path is cart ->
 * `/checkout`, whose preflight is `cartRepository.validateCart()` (availability
 * and coupon only). A customer with Rs 100 of food on delivery therefore
 * reached `createPaymentOrder` and the Razorpay modal with no shortfall copy
 * anywhere. `validateCart()` now carries the same `checkMinimumOrder` gate, so
 * the checkout screen blocks before any gateway intent exists.
 *
 * `@vitest-environment jsdom` because the cart store persists to localStorage.
 */
const offers = vi.hoisted(() => ({ apply: vi.fn(), remove: vi.fn() }));
vi.mock("../src/features/offers/repositories/OfferRepository", () => ({
  offerRepository: offers,
}));

const storeState = vi.hoisted(() => ({
  activeStore: { id: "store_demo", pricing: {} as { minOrderAmount?: number }, isOpen: true },
  fulfillment: "delivery" as "delivery" | "takeaway" | "dinein",
}));
vi.mock("../src/features/stores/state/storeStore", () => ({
  useStoreSelection: {
    getState: () => ({
      ...storeState,
      setFulfillment: (f: "delivery" | "takeaway" | "dinein") => {
        storeState.fulfillment = f;
      },
    }),
  },
}));

import { useCartStore } from "../src/features/cart/state/cartStore";
import { cartRepository } from "../src/features/cart/repositories/CartRepository";
import type { CartLine } from "../src/features/cart/models";

const line = (unitPrice: number): CartLine => ({
  lineId: "line_p1",
  productId: "p1",
  storeId: "store_demo",
  name: "Fries",
  unitPrice,
  price: unitPrice,
  quantity: 1,
  modifiers: [],
  availability: "available",
});

beforeEach(() => {
  offers.apply.mockReset();
  storeState.activeStore.pricing = {};
  storeState.fulfillment = "delivery";
  useCartStore.getState().reset("store_demo");
  const cart = useCartStore.getState();
  cart.addLine(line(100));
  // A live price lock: validateCart only refreshes when it has expired, and
  // this test is about the minimum, not availability refresh.
  useCartStore.setState({ priceLockExpiresAt: Date.now() + 10 * 60_000 });
});

describe("cartRepository.validateCart enforces the delivery minimum (C6)", () => {
  it("blocks a Rs 100 delivery basket with the shortfall, before any gateway step", async () => {
    const res = await cartRepository.validateCart();

    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data.valid).toBe(false);
    const issue = res.data.issues.find((i) => i.code === "min_order");
    // 149 - 100 = 49
    expect(issue?.message).toContain("₹49");
    expect(issue?.message).toContain("₹149");
  });

  it("uses the storefront's mins when one is configured", async () => {
    storeState.activeStore.pricing = { minOrderAmount: 300 };
    const res = await cartRepository.validateCart();
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data.issues.find((i) => i.code === "min_order")?.message).toContain("₹200");
  });

  it("does not impose a minimum on takeaway", async () => {
    storeState.fulfillment = "takeaway";
    const res = await cartRepository.validateCart();
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data.issues.some((i) => i.code === "min_order")).toBe(false);
  });

  it("accepts a delivery basket that clears the minimum", async () => {
    useCartStore.getState().reset("store_demo");
    useCartStore.getState().addLine(line(200));
    useCartStore.setState({ priceLockExpiresAt: Date.now() + 10 * 60_000 });

    const res = await cartRepository.validateCart();
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data.valid).toBe(true);
  });
});
