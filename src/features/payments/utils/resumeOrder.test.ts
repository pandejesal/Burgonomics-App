/**
 * P2 — resume-payment classification: a fresh abandoned order (no payment
 * attempt yet) is payable, not blocked as "under review"; a fresh attempt
 * is blocked; legacy flat-string / CANCELED-alias terminal orders are
 * blocked and never payable.
 */
import { describe, expect, it } from "vitest";
import type { Order } from "@/features/orders/models";
import { classifyResumableOrder } from "./resumeOrder";

const NOW = Date.now();

function makeOrder(overrides: Record<string, unknown> = {}): Order {
  const payment = {
    method: "online",
    label: "Pay Online",
    status: "pending",
    ...((overrides.payment as Record<string, unknown> | undefined) ?? {}),
  };
  return {
    id: "ord_resume_p2",
    shortCode: "BG-RP2",
    status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
    fulfillment: "takeaway",
    placedAt: new Date(NOW - 10_000).toISOString(),
    payment,
    totals: { grandTotal: 100 },
    ...overrides,
  } as unknown as Order;
}

describe("classifyResumableOrder (P2)", () => {
  it("fresh abandoned order with no attempt is payable, not under review", () => {
    expect(classifyResumableOrder(makeOrder())).toEqual({ kind: "payable" });
  });

  it("old order with a fresh verifying attempt is blocked for review", () => {
    const order = makeOrder({
      placedAt: new Date(NOW - 3_600_000).toISOString(),
      paymentAttempt: { status: "verifying", startedAt: Date.now() - 30_000 },
    });
    expect(classifyResumableOrder(order)).toEqual({
      kind: "blocked",
      reason: "review",
    });
  });

  it("legacy flat-string CANCELED status is blocked cancelled, never payable", () => {
    expect(classifyResumableOrder(makeOrder({ status: "CANCELED" }))).toEqual({
      kind: "blocked",
      reason: "cancelled",
    });
    expect(
      classifyResumableOrder(
        makeOrder({ status: "CANCELED", cancellationReason: "payment_not_completed" }),
      ),
    ).toEqual({ kind: "blocked", reason: "expired" });
  });

  it("status.code CANCELED with unknown kind is blocked cancelled", () => {
    const order = makeOrder({
      status: { code: "CANCELED", label: "Update in progress", kind: "unknown", terminal: false },
    });
    expect(classifyResumableOrder(order)).toEqual({
      kind: "blocked",
      reason: "cancelled",
    });
  });

  it("flat-string FAILED is blocked failed; cancelled meta stays blocked", () => {
    expect(classifyResumableOrder(makeOrder({ status: "FAILED" }))).toEqual({
      kind: "blocked",
      reason: "failed",
    });
    expect(
      classifyResumableOrder(
        makeOrder({
          status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
        }),
      ),
    ).toEqual({ kind: "blocked", reason: "cancelled" });
  });

  it("captured/completed order still reads paid", () => {
    expect(classifyResumableOrder(makeOrder({ payment: { status: "completed" } }))).toEqual({
      kind: "paid",
    });
  });

  it("zero-payable order is refused as zero due, never payable (W20-R1 F01)", () => {
    // The gateway refuses amount <= 0 and the repository would mark the order
    // payment-failed, so a fully discounted order must not resume as payable.
    expect(classifyResumableOrder(makeOrder({ totals: { subtotal: 150, grandTotal: 0 } }))).toEqual(
      { kind: "zero_due" },
    );
    expect(
      classifyResumableOrder(
        makeOrder({ totals: { subtotal: 150, grandTotal: 50 }, loyaltyPointsRedeemed: 50 }),
      ),
    ).toEqual({ kind: "zero_due" });
  });

  it("an unreadable total is blocked failed, never payable or zero due (W30-R1 P3)", () => {
    // `orderPayableAmount` returns null for these documents. Falling through to
    // "payable" asked the gateway for a fabricated amount, and reading null as
    // zero would have said "nothing to pay" for a document we cannot read.
    for (const totals of [
      { subtotal: 150, grandTotal: -50 },
      { subtotal: 150, grandTotal: Number.NaN },
      { subtotal: 150, grandTotal: Number.POSITIVE_INFINITY },
      { subtotal: 150 },
      {},
      undefined,
    ]) {
      expect(classifyResumableOrder(makeOrder({ totals }))).toEqual({
        kind: "blocked",
        reason: "failed",
      });
    }
  });
});
