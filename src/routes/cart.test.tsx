/**
 * Cart route bill specification — the numbers the cart actually charges.
 *
 * These tests used to re-implement the formula locally (including a retired
 * loyalty-coin term and a static ₹349 free-delivery threshold that the app does
 * not have). They now exercise the REAL single source, `cartBillView`, so a
 * change to the equation cannot leave a green test asserting a fiction.
 */
import { describe, it, expect } from "vitest";
import { cartBillView } from "@/features/cart/utils/cartBill";
import { calculateOrderTotals } from "@/shared/pricing/pricingEngine";
import type { CartTotals } from "@/features/cart/models";

const NOW = Date.now();

describe("Cart Route & Financial Calculations Specification Suite", () => {
  describe("1. 5% GST Restaurant Tax Breakdown", () => {
    it("computes 5% composite GST added at checkout with an exact half split", () => {
      const totals = calculateOrderTotals({
        items: [{ unitPrice: 349, quantity: 1 }],
        fulfillment: "takeaway",
        config: { gstRate: 0.05, packagingFee: 0, deliveryFee: 0, minOrderAmount: 0 },
      });

      // Exclusive GST: 5% on 349 = 17.45, paise-exact.
      expect(totals.foodGst).toBe(17.45);
      expect(totals.taxModel).toBe("exclusive");
      const gstPaise = Math.round(totals.foodGst * 100);
      const cgstPaise = Math.round(gstPaise / 2);
      const sgstPaise = gstPaise - cgstPaise;
      expect((cgstPaise + sgstPaise) / 100).toBe(totals.foodGst);
    });
  });

  describe("2. Packaging is server-decided, never a static client fee", () => {
    it("carries the engine packaging fee into To Pay when a quote is usable", () => {
      const engine = calculateOrderTotals({
        items: [{ unitPrice: 400, quantity: 1 }],
        fulfillment: "takeaway",
        config: { gstRate: 0.05, packagingFee: 20, deliveryFee: 0, minOrderAmount: 0 },
      });
      // The engine returns `packagingFee`; the cart DTO (`CartTotals`) names the
      // same figure `packingFee`. The repository maps one to the other.
      const totals = { ...engine, packingFee: engine.packagingFee } as unknown as CartTotals;

      const view = cartBillView({
        totals,
        checkoutFees: {
          status: "ready",
          orderType: "takeaway",
          packagingFee: 20,
          deliveryFee: 0,
          deliveryQuoteId: null,
          provider: null,
          expiresAt: null,
        },
        fulfillment: "takeaway",
        subtotal: 400,
        discountAmount: 0,
        now: NOW,
      });

      expect(view.packagingKnown).toBe(true);
      expect(view.packagingFee).toBe(20);
      // 400 + 20 packaging + 5% GST on both = 441.
      expect(view.toPay).toBe(441);
    });

    it("waives the packaging row for dine-in", () => {
      const view = cartBillView({
        totals: null,
        checkoutFees: { status: "idle" },
        fulfillment: "dinein",
        subtotal: 400,
        discountAmount: 0,
        now: NOW,
      });
      expect(view.packagingKnown).toBe(false);
      expect(view.packagingFee).toBe(0);
      expect(view.toPay).toBe(420); // 400 + 5% food GST only
    });
  });

  describe("3. Loyalty redemption is retired", () => {
    it("has no coin term in the payable", () => {
      const view = cartBillView({
        totals: null,
        checkoutFees: { status: "idle" },
        fulfillment: "delivery",
        subtotal: 600,
        discountAmount: 0,
        now: NOW,
      });

      // Owner decision 2026-11-20: loyalty/coins are gone. Nothing may deduct
      // them — the payable is food + GST only while fees are unquoted.
      expect(Object.keys(view)).not.toContain("coinsRedeemed");
      expect(view.toPay).toBe(630);
    });
  });

  describe("4. Final 'To Pay' Precision & Non-Negative Clamp", () => {
    it("charges the discounted food plus exclusive GST", () => {
      const view = cartBillView({
        totals: null,
        checkoutFees: { status: "idle" },
        fulfillment: "delivery",
        subtotal: 400,
        discountAmount: 50,
        now: NOW,
      });

      // (400 - 50) + 5% = 367.50, no tip, no coins.
      expect(view.toPay).toBe(367.5);
    });

    it("clamps the payable at zero when the discount exceeds the bill", () => {
      const view = cartBillView({
        totals: null,
        checkoutFees: { status: "idle" },
        fulfillment: "delivery",
        subtotal: 100,
        discountAmount: 120,
        now: NOW,
      });

      expect(view.toPay).toBe(0);
    });
  });
});
