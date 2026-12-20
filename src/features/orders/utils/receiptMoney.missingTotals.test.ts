import { describe, expect, it } from "vitest";
import { resolveReceiptMoney } from "./receiptMoney";
import type { Order } from "../models";

/**
 * W27-R1: a legacy order with no usable grand total used to coerce it to 0,
 * reconcile 0 + informational GST 0, and print a fabricated "Order Total
 * ₹0.00" on both the track receipt and the downloaded invoice. The contract is
 * that `total: null` withholds the figure, so every unusable grand total must
 * resolve to "Total unavailable" with no rows and no line prices.
 */
const legacyOrder = (totals: unknown, overrides: Record<string, unknown> = {}): Order =>
  ({
    id: "ord_missing_totals",
    shortCode: "BG-NOTOT",
    status: { code: "DELIVERED", label: "Delivered", kind: "completed", terminal: true },
    fulfillment: "delivery",
    items: [{ name: "Hero Burger", quantity: 1, unitPrice: 199 }],
    totals,
    payment: { method: "online", label: "Paid Online", status: "paid" },
    placedAt: new Date("2026-10-01T10:00:00Z").toISOString(),
    ...overrides,
  }) as unknown as Order;

const expectUnavailable = (money: ReturnType<typeof resolveReceiptMoney>): void => {
  expect(money.source).toBe("legacy");
  expect(money.totalLabel).toBe("Total unavailable");
  expect(money.total).toBeNull();
  expect(money.rows).toEqual([]);
  expect(money.itemPrices).toEqual([]);
};

describe("receiptMoney — an unusable grand total is withheld, never fabricated as 0", () => {
  it("totals absent", () => {
    expectUnavailable(resolveReceiptMoney(legacyOrder(undefined)));
  });

  it("totals empty object", () => {
    expectUnavailable(resolveReceiptMoney(legacyOrder({})));
  });

  it("grandTotal null or undefined", () => {
    expectUnavailable(resolveReceiptMoney(legacyOrder({ grandTotal: null })));
    expectUnavailable(resolveReceiptMoney(legacyOrder({ grandTotal: undefined })));
  });

  it("grandTotal NaN or Infinity", () => {
    expectUnavailable(resolveReceiptMoney(legacyOrder({ grandTotal: Number.NaN })));
    expectUnavailable(resolveReceiptMoney(legacyOrder({ grandTotal: Number.POSITIVE_INFINITY })));
    expectUnavailable(resolveReceiptMoney(legacyOrder({ grandTotal: Number.NEGATIVE_INFINITY })));
  });

  it("grandTotal a numeric string is not a number", () => {
    expectUnavailable(resolveReceiptMoney(legacyOrder({ grandTotal: "199" })));
  });

  it("negative grandTotal is not a total", () => {
    expectUnavailable(resolveReceiptMoney(legacyOrder({ grandTotal: -1 })));
  });

  it("recovers a valid server pricing total when totals is absent, still neutral", () => {
    // The server reprices at intent time into `pricing` and never overwrites
    // `totals`, so a totals-less document with a pricing stamp still has money.
    const money = resolveReceiptMoney(
      legacyOrder(undefined, {
        pricing: {
          foodSubtotal: 268,
          discount: 54,
          deliveryFee: 45,
          gst: 10.19,
          grandTotal: 259,
        },
        payment: { method: "upi", status: "paid", capturedAmountPaise: 25900 },
      }),
    );

    expect(money.source).toBe("legacy");
    expect(money.totalLabel).toBe("Order Total");
    expect(money.total).toBe(259);
    // An uncorroborated capture field never becomes a Paid claim.
    expect(money.totalLabel).not.toBe("Total Amount Paid");
  });

  it("withholds even the pricing fallback when it is not a real number", () => {
    expectUnavailable(
      resolveReceiptMoney(legacyOrder(undefined, { pricing: { grandTotal: Number.NaN } })),
    );
    expectUnavailable(
      resolveReceiptMoney(legacyOrder(undefined, { pricing: { grandTotal: "259" } })),
    );
  });

  it("a real numeric zero (free order) stays a valid Order Total", () => {
    const money = resolveReceiptMoney(
      legacyOrder({ subtotal: 0, taxes: 0, grandTotal: 0 }, { items: [] }),
    );

    expect(money.source).toBe("legacy");
    expect(money.totalLabel).toBe("Order Total");
    expect(money.total).toBe(0);
    // The honest zero bill still shows its reconciling rows.
    expect(money.rows.length).toBeGreaterThan(0);
  });

  it("a valid grandTotal without a subtotal still derives one and reconciles", () => {
    const money = resolveReceiptMoney(legacyOrder({ taxes: 9.48, grandTotal: 199 }));

    expect(money.totalLabel).toBe("Order Total");
    expect(money.total).toBe(199);
    expect(money.rows.find((row) => row.label === "Subtotal")?.amount).toBe(199);
  });

  it("a corrupt sibling fee never poisons a valid total", () => {
    const money = resolveReceiptMoney(
      legacyOrder({ subtotal: 199, taxes: 9.48, grandTotal: 199, deliveryFee: "oops" }),
    );

    expect(money.total).toBe(199);
    for (const row of money.rows) expect(Number.isFinite(row.amount)).toBe(true);
  });
});
