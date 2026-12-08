import { describe, expect, it } from "vitest";
import { resolveReceiptMoney } from "./receiptMoney";
import type { Order } from "../models";

/**
 * Server evidence is the only thing that can turn a neutral receipt total into
 * a payment claim. Counter UPI is paid at the till at entry: its zero-total sale
 * is a real payment, but it is neither a gateway capture nor a cash hand-over.
 */
const stamp = (overrides: Record<string, unknown> = {}) => ({
  kind: "counter_upi",
  paise: 25900,
  stampedAtMs: 1763800000000,
  by: "server",
  ...overrides,
});

const order = (overrides: Record<string, unknown> = {}): Order =>
  ({
    id: "ord_counter_upi",
    shortCode: "BG-COUNTER",
    status: { code: "DELIVERED", label: "Delivered", kind: "completed", terminal: true },
    fulfillment: "takeaway",
    items: [{ name: "Hero Burger", quantity: 1, unitPrice: 259 }],
    totals: { subtotal: 259, taxes: 0, grandTotal: 259 },
    pricing: {
      foodSubtotal: 259,
      packagingFee: 0,
      deliveryFee: 0,
      gst: 0,
      discount: 0,
      loyaltyDiscount: 0,
      grandTotal: 259,
    },
    payment: { method: "upi", status: "completed" },
    ...overrides,
  }) as unknown as Order;

const counterUpiOrder = (overrides: Record<string, unknown> = {}): Order =>
  order({ receiptEvidence: stamp(), counterUpiCollectedPaise: 25900, ...overrides });

const expectNeutral = (money: ReturnType<typeof resolveReceiptMoney>): void => {
  expect(money.source).toBe("legacy");
  expect(money.totalLabel).toBe("Order Total");
};

describe("receiptMoney — counter UPI is paid at the counter, not online or in cash", () => {
  it("accepts a server counter-UPI stamp and prints the truthful paid-at-counter label", () => {
    const money = resolveReceiptMoney(counterUpiOrder());

    expect(money.source).toBe("counter_upi");
    expect(money.totalLabel).toBe("Paid at counter (UPI)");
    expect(money.total).toBe(259);
    expect(money.totalLabel).not.toMatch(/cash|online/i);
    expect(money.rows.find((row) => row.label === "Subtotal")?.amount).toBe(259);
  });

  it("accepts zero paise for a zero-total sale legitimately paid at the counter", () => {
    const money = resolveReceiptMoney(
      counterUpiOrder({
        receiptEvidence: stamp({ paise: 0 }),
        counterUpiCollectedPaise: 0,
        items: [],
        totals: { subtotal: 0, taxes: 0, grandTotal: 0 },
        pricing: {
          foodSubtotal: 0,
          packagingFee: 0,
          deliveryFee: 0,
          gst: 0,
          discount: 0,
          loyaltyDiscount: 0,
          grandTotal: 0,
        },
      }),
    );

    expect(money.source).toBe("counter_upi");
    expect(money.totalLabel).toBe("Paid at counter (UPI)");
    expect(money.total).toBe(0);
  });

  it("keeps capture and cash labels and rejects their zero or negative amounts", () => {
    const captured = resolveReceiptMoney(
      order({
        receiptEvidence: stamp({ kind: "capture" }),
        payment: { method: "upi", status: "paid", capturedAmountPaise: 25900 },
      }),
    );
    expect(captured.source).toBe("capture");
    expect(captured.totalLabel).toBe("Total Amount Paid");
    expect(captured.total).toBe(259);

    const cash = resolveReceiptMoney(
      order({
        paymentChannel: "cash",
        cashCollectedPaise: 25900,
        cashDuePaise: 25900,
        receiptEvidence: stamp({ kind: "cash" }),
        payment: { method: "cod", status: "completed" },
      }),
    );
    expect(cash.source).toBe("cash_collected");
    expect(cash.totalLabel).toBe("Amount Collected");
    expect(cash.total).toBe(259);

    expectNeutral(
      resolveReceiptMoney(
        order({
          receiptEvidence: stamp({ kind: "capture", paise: 0 }),
          payment: { method: "upi", status: "paid", capturedAmountPaise: 0 },
        }),
      ),
    );
    expectNeutral(
      resolveReceiptMoney(
        order({
          paymentChannel: "cash",
          cashCollectedPaise: 0,
          receiptEvidence: stamp({ kind: "cash", paise: 0 }),
        }),
      ),
    );
    expectNeutral(
      resolveReceiptMoney(
        order({
          receiptEvidence: stamp({ kind: "capture", paise: -25900 }),
          payment: { method: "upi", status: "paid", capturedAmountPaise: -25900 },
        }),
      ),
    );
  });

  it("rejects unknown evidence kinds", () => {
    expectNeutral(
      resolveReceiptMoney(
        order({
          receiptEvidence: stamp({ kind: "wallet" }),
          counterUpiCollectedPaise: 25900,
        }),
      ),
    );
    expectNeutral(
      resolveReceiptMoney(
        order({
          receiptEvidence: stamp({ kind: "upi" }),
          counterUpiCollectedPaise: 25900,
        }),
      ),
    );
  });

  it("rejects forged evidence: client stamp, non-integer paise or bad timestamp", () => {
    expectNeutral(
      resolveReceiptMoney(counterUpiOrder({ receiptEvidence: stamp({ by: "client" }) })),
    );
    expectNeutral(
      resolveReceiptMoney(
        counterUpiOrder({
          receiptEvidence: stamp({ paise: 25900.5 }),
          counterUpiCollectedPaise: 25900,
        }),
      ),
    );
    expectNeutral(
      resolveReceiptMoney(counterUpiOrder({ receiptEvidence: stamp({ stampedAtMs: 0 }) })),
    );
    expectNeutral(
      resolveReceiptMoney(counterUpiOrder({ receiptEvidence: stamp({ stampedAtMs: Number.NaN }) })),
    );
    expectNeutral(
      resolveReceiptMoney(counterUpiOrder({ receiptEvidence: stamp({ stampedAtMs: -1 }) })),
    );
    expectNeutral(resolveReceiptMoney(counterUpiOrder({ receiptEvidence: "forged" })));
  });

  it("rejects a valid stamp whose counter-UPI amount disagrees with the server field", () => {
    expectNeutral(resolveReceiptMoney(counterUpiOrder({ counterUpiCollectedPaise: 19900 })));
    // A counter-UPI stamp must not borrow a gateway capture field as proof.
    expectNeutral(
      resolveReceiptMoney(
        order({
          receiptEvidence: stamp(),
          payment: { method: "upi", status: "paid", capturedAmountPaise: 25900 },
        }),
      ),
    );
  });
});
