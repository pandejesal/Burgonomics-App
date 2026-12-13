import { describe, expect, it } from "vitest";
import { resolveReceiptMoney } from "./receiptMoney";
import type { Order } from "../models";

/** Rider-booking cancels write `cancelledAt` on live, rebookable orders. */
const order = (overrides: Record<string, unknown> = {}): Order =>
  ({
    id: "ord_rider_cancel",
    shortCode: "BG-RIDER",
    status: { code: "PREPARING", label: "Preparing", kind: "upcoming", terminal: false },
    fulfillment: "delivery",
    items: [{ name: "Hero Burger", quantity: 1, unitPrice: 259 }],
    totals: { subtotal: 259, taxes: 0, grandTotal: 259 },
    payment: { method: "upi", status: "paid" },
    cancelledAt: "2026-12-13T11:00:00.000Z",
    ...overrides,
  }) as unknown as Order;

describe("receiptMoney — rider-booking cancel on a live order", () => {
  it("cancelledAt alone keeps the total (status does not read cancelled)", () => {
    const money = resolveReceiptMoney(order());
    expect(money.source).not.toBe("cancelled");
    expect(money.totalLabel).toBe("Order Total");
    expect(money.total).toBe(259);
  });

  it("same cancelledAt with a cancelled status still withholds the total", () => {
    const money = resolveReceiptMoney(
      order({
        status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
      }),
    );
    expect(money.source).toBe("cancelled");
    expect(money.totalLabel).toBe("Order Cancelled");
    expect(money.total).toBeNull();
  });
});
