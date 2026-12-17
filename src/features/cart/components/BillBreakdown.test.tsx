/** @vitest-environment jsdom */
import { describe, it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

import { BillBreakdown } from "./BillBreakdown";
import { cartBillView } from "../utils/cartBill";
import { formatINR } from "@/core/utils/format";
import { calculateOrderTotals } from "@/shared/pricing/pricingEngine";
import type { CartTotals } from "@/features/cart/models";

/** The rendered "To Pay" amount — the last row's mono value. */
function toPayAmount(html: string): string {
  const match = html.match(/To Pay<\/span><span[^>]*>([\s\S]*?)<\/span>/);
  return match ? match[1].trim() : "";
}

/**
 * BillBreakdown no longer owns the bill equation. `toPay` is computed once by
 * `cartBillView` and printed verbatim, so every case below passes the number a
 * caller would. The retired loyalty coin term must not come back.
 */
describe("Exclusive-GST bill display suite", () => {
  it("presents the same bill as a flat section, not another nested card", () => {
    const html = renderToStaticMarkup(
      <BillBreakdown subtotal={418} gstAmount={20.9} toPay={438.9} />,
    );
    const container = document.createElement("div");
    container.innerHTML = html;
    expect(container.firstElementChild?.classList.contains("border-t")).toBe(true);
    expect(container.firstElementChild?.classList.contains("border")).toBe(false);
    expect(container.firstElementChild?.className).not.toContain("shadow");
    expect(toPayAmount(html)).toBe(formatINR(438.9)); // 418 + 20.90 GST
  });

  describe("1. 5% GST is added at checkout on top of the pre-GST subtotal", () => {
    it("adds GST to To Pay when no fees apply", () => {
      // Menu prices EXCLUDE 5% GST (2.5% CGST + 2.5% SGST added at checkout).
      const html = renderToStaticMarkup(
        <BillBreakdown subtotal={349} gstAmount={17} toPay={366} fulfillment="delivery" />,
      );

      // 349 + 0 + 0 + 17 = 366 — GST is charged once, on top.
      expect(toPayAmount(html)).toBe(formatINR(366));
    });

    it("labels the bill and GST line as added at checkout", () => {
      const html = renderToStaticMarkup(
        <BillBreakdown subtotal={349} gstAmount={17} toPay={366} fulfillment="delivery" />,
      );

      expect(html).toContain("GST added at checkout (5%)");
      expect(html).toContain("GST (5%)");
      expect(html).not.toContain("Incl. GST");
      // The GST figure is shown for transparency.
      expect(html).toContain(formatINR(17));
    });

    it("renders the CGST/SGST split as perceivable text, not a hover tooltip (W5-R1-F6)", () => {
      const html = renderToStaticMarkup(
        <BillBreakdown subtotal={349} gstAmount={17} toPay={366} fulfillment="delivery" />,
      );
      const container = document.createElement("div");
      container.innerHTML = html;
      const text = container.textContent ?? "";

      // Both halves are readable without hover/keyboard access to a title.
      expect(text).toContain("2.5% CGST");
      expect(text).toContain("2.5% SGST");
      expect(text).toContain(formatINR(8.5));
      // The split reconciles to the GST row: 8.50 + 8.50 = 17.00.
      expect(text).toContain(formatINR(17));
      expect(container.querySelector("[title]")).toBeNull();
      // Packaging is unknown by default here (fee 0), so no GST-on-packaging claim.
      expect(text).not.toContain("GST on packaging");
    });

    it("claims GST on packaging only when the packaging fee is known (W5-R1-F6)", () => {
      const known = document.createElement("div");
      known.innerHTML = renderToStaticMarkup(
        <BillBreakdown
          subtotal={349}
          gstAmount={18}
          packagingFee={20}
          toPay={387}
          fulfillment="delivery"
        />,
      );
      expect(known.textContent).toContain("includes GST on packaging");

      const unknown = document.createElement("div");
      unknown.innerHTML = renderToStaticMarkup(
        <BillBreakdown
          subtotal={349}
          gstAmount={17}
          packagingKnown={false}
          packagingFee={20}
          toPay={366}
          fulfillment="delivery"
        />,
      );
      // An unknown packaging fee carries no GST claim — the old title asserted
      // one unconditionally.
      expect(unknown.textContent).not.toContain("GST on packaging");
    });

    it("never prints a static delivery fee when the fare is only known at checkout", () => {
      const html = renderToStaticMarkup(
        <BillBreakdown
          subtotal={349}
          gstAmount={17}
          toPay={366}
          deliveryFeeKnown={false}
          fulfillment="delivery"
        />,
      );

      expect(html).toContain("Calculated at checkout");
      expect(html).not.toContain("FREE");
      expect(html).not.toMatch(/₹\s*(35|40)\b/);
      // The unknown fare is not added to the payable; GST still is.
      expect(toPayAmount(html)).toBe(formatINR(366));
    });

    it("says packaging is calculated at checkout and omits it from the estimate", () => {
      const html = renderToStaticMarkup(
        <BillBreakdown
          subtotal={349}
          gstAmount={17}
          toPay={366}
          packagingKnown={false}
          packagingFee={20}
          deliveryFeeKnown={false}
          fulfillment="delivery"
        />,
      );

      expect(html).toContain("Packaging");
      expect(html).toContain("Calculated at checkout");
      // P2: the client must not print a packaging number it cannot know.
      expect(html).not.toMatch(/₹\s*20\b/);
      // Packaging (and its GST) are unknown on the cart; food GST is added.
      expect(toPayAmount(html)).toBe(formatINR(366));
    });
  });

  describe("2. Added-on charges still reach the payable", () => {
    it("adds packaging, delivery and GST — but never a tip or retired coins", () => {
      const subtotal = 400;
      const discount = 50;
      const gst = 20;
      const packaging = 20;
      const delivery = 0; // free delivery above the ₹349 threshold
      // Owner decisions: a legacy tip prop is ignored (2026-11-25 #1) and
      // loyalty redemption is retired (2026-11-20).
      const tip = 20;
      const legacyCoins = 100;

      const html = renderToStaticMarkup(
        <BillBreakdown
          subtotal={subtotal}
          discountAmount={discount}
          gstAmount={gst}
          packagingFee={packaging}
          deliveryFee={delivery}
          toPay={390}
          {...({ tipAmount: tip, coinsRedeemed: legacyCoins } as object)}
          fulfillment="delivery"
        />,
      );

      // 400 - 50 + 20 + 0 + 20 GST = 390 (no tip, no coin deduction).
      expect(toPayAmount(html)).toBe(formatINR(390));
      expect(html).not.toMatch(/delivery partner tip/i);
      expect(html).not.toMatch(/loyalty|coins/i);
      // Total savings banner mirrors the coupon discount only.
      expect(html).toContain(formatINR(50));
    });

    it("waives packaging and delivery for dine-in while still adding GST", () => {
      const html = renderToStaticMarkup(
        <BillBreakdown
          subtotal={299}
          gstAmount={15}
          packagingFee={20}
          deliveryFee={40}
          toPay={314}
          fulfillment="dinein"
        />,
      );

      expect(toPayAmount(html)).toBe(formatINR(314)); // 299 + 15 GST
      expect(html).not.toContain("Restaurant Packaging");
      expect(html).not.toContain("Delivery Fee");
    });

    it("keeps packaging for takeaway but drops the delivery fee", () => {
      const html = renderToStaticMarkup(
        <BillBreakdown
          subtotal={299}
          gstAmount={15}
          packagingFee={20}
          deliveryFee={40}
          toPay={334}
          fulfillment="takeaway"
        />,
      );

      expect(toPayAmount(html)).toBe(formatINR(334)); // 299 + 20 packaging + 15 GST
      expect(html).not.toContain("Delivery Fee");
    });

    it("prints exactly the cartBillView payable, which equals the engine grandTotal", () => {
      const totals = calculateOrderTotals({
        items: [{ unitPrice: 100, quantity: 1 }],
        fulfillment: "takeaway",
        promoDiscount: 10,
        config: { gstRate: 0.05, packagingFee: 15, deliveryFee: 0, minOrderAmount: 0 },
      });
      expect(totals.grandTotal).toBe(110.25);

      const bill = cartBillView({
        totals: { ...totals, packingFee: totals.packagingFee } as unknown as CartTotals,
        checkoutFees: {
          status: "ready",
          orderType: "takeaway",
          packagingFee: 15,
          deliveryFee: 0,
          deliveryQuoteId: null,
          provider: "borzo",
          expiresAt: Date.now() + 60_000,
        },
        fulfillment: "takeaway",
        subtotal: totals.subtotal,
        discountAmount: totals.promoDiscount,
      });

      const html = renderToStaticMarkup(
        <BillBreakdown
          subtotal={totals.subtotal}
          discountAmount={totals.promoDiscount}
          gstAmount={totals.taxes}
          packagingFee={totals.packagingFee}
          toPay={bill.toPay}
          fulfillment="takeaway"
        />,
      );

      expect(toPayAmount(html)).toBe(formatINR(totals.grandTotal));
    });
  });

  describe("3. Non-negative clamp", () => {
    it("clamps To Pay to zero when discounts exceed the bill", () => {
      // cartBillView is the clamp owner; this asserts the printer respects it.
      const html = renderToStaticMarkup(
        <BillBreakdown
          subtotal={100}
          discountAmount={80}
          gstAmount={5}
          toPay={0}
          fulfillment="delivery"
        />,
      );

      expect(toPayAmount(html)).toBe(formatINR(0));
    });
  });
});
