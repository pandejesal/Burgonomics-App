import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { offersService } from "../src/features/offers/services/offersService";

/**
 * C8 (session 20261129, customer-logic verification, Medium): coupon entry on
 * /offers always failed.
 *
 * `submitCoupon` pre-validated the code with `offerRepository.validateCoupon(code,
 * { storeId, fulfillment, subtotal: 0 })` - no `lines`. The quote refuses a
 * line-less request locally with CART_EMPTY ("Add something to your cart
 * first.") before any request, so every manual code on that screen failed
 * even though the screen had already checked the cart has items. The apply
 * call two lines later (`cartRepository.applyPromo({ code })`) builds the real
 * line projection and asks the server; it was unreachable.
 */
const offersSrc = readFileSync(resolve(process.cwd(), "src/routes/offers.tsx"), "utf8");
const submitCoupon = (() => {
  const start = offersSrc.indexOf("const submitCoupon = async");
  const end = offersSrc.indexOf("const sections = React.useMemo", start);
  return offersSrc.slice(start, end);
})();

describe("/offers coupon entry reaches the server quote (C8)", () => {
  it("a line-less validation is refused locally - the call the screen used to make", async () => {
    const res = await offersService.validateCoupon("SAVE10", { subtotal: 0 });
    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error.code).toBe("CART_EMPTY");
  });

  it("submitCoupon does not pre-validate without cart lines", () => {
    expect(submitCoupon.length).toBeGreaterThan(0);
    expect(submitCoupon).not.toContain("validateCoupon(");
  });

  it("submitCoupon applies through the cart repository, which sends the lines", () => {
    expect(submitCoupon).toContain("cartRepository.applyPromo({ code })");
  });
});
