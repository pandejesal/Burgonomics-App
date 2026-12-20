/**
 * `orderPayableAmount` is the single source every zero-due decision reads
 * (`No payment due` copy, the zero-payable CTA suppression, resume-payment
 * `zero_due`). A negative/unusable grand total must therefore never be
 * clamped into a PROVEN zero: only a genuine non-negative total may reach
 * the points math.
 */
import { describe, expect, it } from "vitest";
import { orderPayableAmount, type Order } from "./index";

type PayableInput = Pick<Order, "totals" | "loyaltyPointsRedeemed">;

const payableOf = (totals: unknown, loyaltyPointsRedeemed?: unknown): number | null =>
  orderPayableAmount({ totals, loyaltyPointsRedeemed } as unknown as PayableInput);

describe("orderPayableAmount", () => {
  it("subtracts redeemed points from a valid total", () => {
    expect(payableOf({ grandTotal: 250 }, 30)).toBe(220);
  });

  it("keeps a genuine zero total as zero (real zero-due)", () => {
    expect(payableOf({ grandTotal: 0 })).toBe(0);
    expect(payableOf({ grandTotal: 0 }, 0)).toBe(0);
  });

  it("clamps to zero when points cover the whole total", () => {
    expect(payableOf({ grandTotal: 50 }, 50)).toBe(0);
    expect(payableOf({ grandTotal: 50 }, 80)).toBe(0);
  });

  it("fails closed to null for a negative total instead of reading as zero-payable", () => {
    expect(payableOf({ grandTotal: -50 })).toBeNull();
    expect(payableOf({ grandTotal: -50 }, 20)).toBeNull();
  });

  it("fails closed for non-finite totals", () => {
    expect(payableOf({ grandTotal: Number.NaN })).toBeNull();
    expect(payableOf({ grandTotal: Number.POSITIVE_INFINITY })).toBeNull();
    expect(payableOf({ grandTotal: Number.NEGATIVE_INFINITY })).toBeNull();
  });

  it("fails closed for absent totals / grandTotal", () => {
    expect(payableOf(undefined)).toBeNull();
    expect(payableOf({})).toBeNull();
    expect(payableOf({ grandTotal: null })).toBeNull();
    expect(payableOf({ grandTotal: "250" })).toBeNull();
  });

  it("ignores non-finite points rather than poisoning a valid total", () => {
    expect(payableOf({ grandTotal: 100 }, Number.NaN)).toBe(100);
    expect(payableOf({ grandTotal: 100 }, Number.POSITIVE_INFINITY)).toBe(100);
    expect(payableOf({ grandTotal: 100 }, Number.NEGATIVE_INFINITY)).toBe(100);
    expect(payableOf({ grandTotal: 100 }, "10")).toBe(100);
  });

  it("never lets negative points increase the payable above the grand total", () => {
    // A discount cannot be negative: subtracting -50 would ask for 150 on a
    // 100 order.
    expect(payableOf({ grandTotal: 100 }, -50)).toBe(100);
    expect(payableOf({ grandTotal: 250 }, -1)).toBe(250);
  });

  it("keeps a zero total zero-due even with negative points", () => {
    // The zero-due classification (`=== 0`) must not be broken by junk points.
    expect(payableOf({ grandTotal: 0 }, -50)).toBe(0);
    expect(payableOf({ grandTotal: 0 }, Number.NaN)).toBe(0);
  });

  it("never returns more than the grand total for any points value", () => {
    for (const points of [-100, -1, 0, 1, 100, Number.NaN, Number.POSITIVE_INFINITY]) {
      const payable = payableOf({ grandTotal: 100 }, points);
      expect(payable).not.toBeNull();
      expect(payable as number).toBeLessThanOrEqual(100);
      expect(payable as number).toBeGreaterThanOrEqual(0);
    }
  });
});
