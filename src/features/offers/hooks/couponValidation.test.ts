/**
 * W8-R1-F7 — the only live coverage of `validateAndCalculateCoupon`.
 *
 * The old BOGO suite (`tests/offers-bogo.test.ts`) was `describe.skip`: it
 * asserted a client-side discount engine that no longer exists, so it neither
 * ran nor described the code. These pin the CURRENT contract: eligibility and
 * the amount are the SERVER's answer (quote or offer status); this function
 * never computes a discount from a subtotal.
 */
import { describe, expect, it } from "vitest";
import { validateAndCalculateCoupon } from "./couponValidation";
import type { Offer } from "../models";

const offer = (patch: Partial<Offer> = {}): Offer => ({
  id: "offer_1",
  type: "coupon",
  title: "Flat ₹100 off",
  description: "₹100 off on orders above ₹399",
  code: "SAVE100",
  automatic: false,
  discount: { mode: "flat", value: 100, label: "₹100 OFF" },
  eligibility: { minOrderValue: 399 },
  status: "active",
  ...patch,
});

describe("validateAndCalculateCoupon — server quote wins", () => {
  it("lets a valid quote override a non-active offer status", () => {
    const result = validateAndCalculateCoupon(offer({ status: "expired" }), 1000, [], {
      valid: true,
      discount: 40,
    });

    expect(result).toEqual({ isValid: true, discountAmount: 40 });
  });

  it("surfaces the server's refusal reason", () => {
    const result = validateAndCalculateCoupon(offer(), 1000, [], {
      valid: false,
      message: "Minimum order ₹399 to use this coupon.",
    });

    expect(result.isValid).toBe(false);
    expect(result.discountAmount).toBe(0);
    expect(result.errorMessage).toBe("Minimum order ₹399 to use this coupon.");
  });

  it("falls back to the savings line, then to neutral copy, when the refusal is bare", () => {
    const withLabel = validateAndCalculateCoupon(offer(), 1000, [], {
      valid: false,
      savingsLabel: "No saving with this code.",
    });
    expect(withLabel.errorMessage).toBe("No saving with this code.");

    const bare = validateAndCalculateCoupon(offer(), 1000, [], { valid: false });
    expect(bare.errorMessage).toBe("This coupon can't be used right now.");
  });

  it("treats a quote with no `valid` flag as valid only when it discounts something", () => {
    expect(validateAndCalculateCoupon(offer(), 0, [], { discount: 50 }).isValid).toBe(true);
    expect(validateAndCalculateCoupon(offer(), 0, [], { discount: 0 }).isValid).toBe(false);
    expect(validateAndCalculateCoupon(offer(), 0, [], {}).isValid).toBe(false);
  });

  it("honours a quote passed in the legacy second-argument position", () => {
    const result = validateAndCalculateCoupon(offer(), { valid: true, discount: 25 });

    expect(result).toEqual({ isValid: true, discountAmount: 25 });
  });
});

describe("validateAndCalculateCoupon — without a quote the offer status decides", () => {
  it("maps each non-active status to customer copy", () => {
    expect(validateAndCalculateCoupon(offer({ status: "upcoming" })).errorMessage).toBe(
      "This offer isn't available yet.",
    );
    expect(validateAndCalculateCoupon(offer({ status: "expired" })).errorMessage).toBe(
      "This offer has expired.",
    );
    expect(validateAndCalculateCoupon(offer({ status: "exhausted" })).errorMessage).toBe(
      "This offer is no longer available.",
    );
    expect(validateAndCalculateCoupon(offer({ status: "ineligible" })).errorMessage).toBe(
      "This offer isn't available for your cart.",
    );
  });

  it("never computes a discount from the cart subtotal (the server prices it)", () => {
    // A huge subtotal against an active ₹100 offer still quotes 0 locally.
    const result = validateAndCalculateCoupon(offer(), 10_000, []);

    expect(result.isValid).toBe(true);
    expect(result.discountAmount).toBe(0);
  });
});
