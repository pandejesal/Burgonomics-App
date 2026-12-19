/**
 * P2 — the "confirming" grace window is anchored on the payment
 * attempt/open-intent timestamp, not `placedAt`, and terminal
 * cancelled/failed orders (incl. legacy flat-string status and the one-L
 * CANCELED alias) read "not_payable", never "paid".
 */
import { describe, expect, it } from "vitest";
import type { Order } from "../models";
import {
  PAYMENT_CONFIRMING_WINDOW_MS,
  PAYMENT_VERIFYING_MARKER_TTL_MS,
  cancelledOrFailedKind,
  displayOrderStatus,
  orderPaymentState,
  resolveOrderStatus,
} from "./paymentState";
import { resolveStatus } from "./orderStatusEngine";

const NOW = Date.parse("2026-12-13T12:00:00.000Z");
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();

function makeOrder(overrides: Record<string, unknown> = {}): Order {
  const payment = {
    method: "online",
    label: "Pay Online",
    status: "pending",
    ...((overrides.payment as Record<string, unknown> | undefined) ?? {}),
  };
  return {
    id: "ord_p2",
    shortCode: "BG-P2",
    status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
    fulfillment: "takeaway",
    placedAt: iso(30_000),
    payment,
    totals: { grandTotal: 100 },
    ...overrides,
  } as unknown as Order;
}

describe("confirming window anchored on the payment attempt", () => {
  it("fresh abandoned order (placed <2m ago, no attempt) is unpaid, not confirming", () => {
    const order = makeOrder({ placedAt: iso(10_000) });
    expect(orderPaymentState(order, NOW)).toBe("unpaid");
  });

  it("old order with a fresh verifying attempt is confirming", () => {
    const order = makeOrder({
      placedAt: iso(60 * 60_000),
      paymentAttempt: { status: "verifying", startedAt: NOW - 30_000 },
    });
    expect(orderPaymentState(order, NOW)).toBe("confirming");
  });

  it("a live verifying marker keeps the SERVER's 10-minute window, not the 2-minute copy", () => {
    const order = makeOrder({
      placedAt: iso(60 * 60_000),
      paymentAttempt: {
        status: "verifying",
        startedAt: NOW - PAYMENT_CONFIRMING_WINDOW_MS - 60_000,
      },
    });
    expect(orderPaymentState(order, NOW)).toBe("confirming");
  });

  it("a stale sibling 'failed' status cannot re-arm pay while a verify is live", () => {
    const order = makeOrder({
      placedAt: iso(60 * 60_000),
      payment: { method: "online", label: "Pay Online", status: "failed" },
      paymentStatus: "failed",
      paymentAttempt: { status: "verifying", startedAt: NOW - 30_000 },
    });
    expect(orderPaymentState(order, NOW)).toBe("confirming");
  });

  it("a verifying marker older than the server TTL is unpaid again", () => {
    const order = makeOrder({
      placedAt: iso(60 * 60_000),
      paymentAttempt: {
        status: "verifying",
        startedAt: NOW - PAYMENT_VERIFYING_MARKER_TTL_MS - 1_000,
      },
    });
    expect(orderPaymentState(order, NOW)).toBe("unpaid");
  });

  it("reads flat/nested attempt and open-intent timestamps (ISO, epoch s, Firestore)", () => {
    expect(
      orderPaymentState(
        makeOrder({
          placedAt: iso(3_600_000),
          payment: {
            method: "online",
            label: "Pay Online",
            status: "pending",
            lastAttemptAt: iso(5_000),
          },
        }),
        NOW,
      ),
    ).toBe("confirming");
    expect(
      orderPaymentState(
        makeOrder({
          placedAt: iso(3_600_000),
          openIntentAt: Math.floor((NOW - 5_000) / 1000),
        }),
        NOW,
      ),
    ).toBe("confirming");
    expect(
      orderPaymentState(
        makeOrder({
          placedAt: iso(3_600_000),
          paymentAttempt: {
            status: "verifying",
            startedAt: { seconds: Math.floor((NOW - 5_000) / 1000), nanoseconds: 0 },
          },
        }),
        NOW,
      ),
    ).toBe("confirming");
  });

  it("future-skewed attempt still reads confirming, never failed", () => {
    const order = makeOrder({
      placedAt: iso(3_600_000),
      paymentAttempt: { status: "verifying", startedAt: NOW + 60_000 },
    });
    expect(orderPaymentState(order, NOW)).toBe("confirming");
  });

  it("authorized money stays confirming regardless of attempt age", () => {
    const order = makeOrder({ payment: { status: "authorized" } });
    expect(orderPaymentState(order, NOW)).toBe("confirming");
  });
});

describe("terminal cancelled/failed orders are not_payable, never paid", () => {
  const cancelledMeta = {
    code: "CANCELLED",
    label: "Cancelled",
    kind: "cancelled",
    terminal: true,
  };

  it("cancelled order with pending payment is not_payable; history copy preserved", () => {
    const order = makeOrder({ status: cancelledMeta });
    expect(orderPaymentState(order, NOW)).toBe("not_payable");
    expect(displayOrderStatus(order, NOW)).toEqual(cancelledMeta);
  });

  it("failed order with pending payment is not_payable", () => {
    const order = makeOrder({
      status: { code: "FAILED", label: "Failed", kind: "failed", terminal: true },
    });
    expect(orderPaymentState(order, NOW)).toBe("not_payable");
    expect(displayOrderStatus(order, NOW)?.label).toBe("Failed");
  });

  it("legacy flat-string status CANCELED is terminal not_payable with honest meta", () => {
    const order = makeOrder({ status: "CANCELED" });
    expect(cancelledOrFailedKind(order)).toBe("cancelled");
    expect(orderPaymentState(order, NOW)).toBe("not_payable");
    expect(displayOrderStatus(order, NOW)).toEqual({
      code: "CANCELED",
      label: "Cancelled",
      kind: "cancelled",
      terminal: true,
    });
  });

  it("status.code CANCELED with unknown kind is terminal not_payable", () => {
    const order = makeOrder({
      status: { code: "CANCELED", label: "Update in progress", kind: "unknown", terminal: false },
    });
    expect(orderPaymentState(order, NOW)).toBe("not_payable");
    expect(displayOrderStatus(order, NOW)?.kind).toBe("cancelled");
  });

  it("cancelled COD pending is not_payable, not cash", () => {
    const order = makeOrder({
      status: cancelledMeta,
      payment: { method: "cod", status: "cash_pending" },
    });
    expect(orderPaymentState(order, NOW)).toBe("not_payable");
  });

  it("cancelled order WITH a captured/completed marker still reads paid (refund paths)", () => {
    // Counter-UPI till sale cancelled after completion: money moved, the
    // refund-copy helpers depend on "paid"; only the marker-less terminal
    // fallback changed.
    const order = makeOrder({
      status: cancelledMeta,
      payment: { method: "upi", status: "completed" },
    });
    expect(orderPaymentState(order, NOW)).toBe("paid");
  });

  it("completed terminal keeps its historical paid reading; live cash stays cash", () => {
    expect(
      orderPaymentState(
        makeOrder({
          status: { code: "COMPLETED", label: "Completed", kind: "completed", terminal: true },
        }),
        NOW,
      ),
    ).toBe("paid");
    expect(
      orderPaymentState(makeOrder({ payment: { method: "cod", status: "cash_pending" } }), NOW),
    ).toBe("cash");
  });
});

describe("paid/cash flat-string statuses resolve to catalog meta", () => {
  it("returns the catalog label/kind for a paid order with flat status PREPARING", () => {
    // W17-R1-F04: this used to return the raw string, so consumers reading
    // `.label` showed "Status unavailable" / the unknown badge.
    const order = makeOrder({
      status: "PREPARING",
      payment: { method: "online", label: "Pay Online", status: "paid" },
    });
    expect(displayOrderStatus(order, NOW)).toEqual({
      code: "PREPARING",
      label: "Preparing your order",
      kind: "in_progress",
      terminal: false,
    });
  });

  it("resolves the flat status of a cash order too", () => {
    const order = makeOrder({
      status: "OUT_FOR_DELIVERY",
      payment: { method: "cod", label: "Cash", status: "cash_pending" },
    });
    expect(displayOrderStatus(order, NOW)).toMatchObject({
      code: "OUT_FOR_DELIVERY",
      label: "Out for delivery",
      kind: "in_progress",
    });
  });

  it("keeps the flat completed alias meta for DELIVERED", () => {
    expect(
      displayOrderStatus(makeOrder({ status: "DELIVERED", payment: { status: "paid" } }), NOW),
    ).toEqual({
      code: "DELIVERED",
      label: "Delivered",
      kind: "completed",
      terminal: true,
    });
  });

  it("resolves a flat REFUNDED order through the catalog's cancelled terminal (W18-R1-F02)", () => {
    // A local completed-map used to override the catalog here, painting a
    // refunded order green (kind completed -> success badge).
    const order = makeOrder({ status: "REFUNDED", payment: { status: "paid" } });
    expect(displayOrderStatus(order, NOW)).toEqual(resolveStatus("REFUNDED"));
    expect(displayOrderStatus(order, NOW)).toEqual({
      code: "REFUNDED",
      label: "Refunded",
      kind: "cancelled",
      terminal: true,
    });
  });
});

describe("resolveOrderStatus is total over every wire shape", () => {
  it("returns the honest unknown meta for a missing/null status", () => {
    expect(resolveOrderStatus(makeOrder({ status: undefined }))).toEqual({
      code: "UNKNOWN",
      label: "Update in progress",
      kind: "unknown",
      terminal: false,
    });
    expect(resolveOrderStatus(makeOrder({ status: null }))).toEqual({
      code: "UNKNOWN",
      label: "Update in progress",
      kind: "unknown",
      terminal: false,
    });
  });

  it("resolves a flat-string status through the catalog", () => {
    expect(resolveOrderStatus(makeOrder({ status: "preparing" }))).toMatchObject({
      code: "PREPARING",
      kind: "in_progress",
      terminal: false,
    });
  });

  it("fills a code-less meta from the catalog but keeps its honest fields", () => {
    expect(
      resolveOrderStatus(makeOrder({ status: { label: "Kitchen is on it", kind: "in_progress" } })),
    ).toEqual({
      code: "UNKNOWN",
      label: "Kitchen is on it",
      kind: "in_progress",
      terminal: false,
    });
  });

  it("never leaks a non-string kind or terminal from a malformed row", () => {
    const resolved = resolveOrderStatus(
      makeOrder({ status: { code: "PLACED", kind: 42, terminal: "yes" } }),
    );
    expect(resolved.kind).toBe("upcoming");
    expect(resolved.terminal).toBe(false);
  });
});
