/** @vitest-environment jsdom */
import { describe, it, expect, vi } from "vitest";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { OrderHistoryCard } from "./OrderHistoryCard";
import type { Order } from "../models";

// The card navigates through TanStack Router and reads the reorder hook;
// mount it standalone with benign stubs (same approach as the track suite).
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
  Link: ({ children, ...props }: React.ComponentProps<"a">) => <a {...props}>{children}</a>,
}));

vi.mock("../hooks/useReorderItems", () => ({
  useReorderItems: () => ({
    reorder: vi.fn(),
    isReordering: false,
    outOfStockModal: { isOpen: false },
    confirmReorderRemaining: vi.fn(),
    dismissOutOfStockModal: vi.fn(),
  }),
}));

vi.mock("./InvoiceDownloadButton", () => ({
  InvoiceDownloadButton: () => null,
}));

const makeOrder = (fulfillment: string, terminal = false): Order =>
  ({
    id: "ord_1",
    shortCode: "BG1234",
    status: terminal
      ? { code: "DELIVERED", label: "Delivered", kind: "completed", terminal: true }
      : { code: "PLACED", label: "Order Placed", kind: "in_progress", terminal: false },
    fulfillment,
    placedAt: Date.now(),
    totals: { grandTotal: 299 },
    items: [{ name: "Big Bang Burger", quantity: 1, unitPrice: 299 }],
    payment: { method: "cod" },
  }) as unknown as Order;

describe("O-09: courier tracking promise is delivery-only", () => {
  it("offers delivery tracking without inventing a courier or a live GPS feed", () => {
    const html = renderToStaticMarkup(<OrderHistoryCard order={makeOrder("delivery")} />);
    // Short label: "Track delivery" wrapped to two lines inside a 92px button.
    expect(html).toContain("Track");
    expect(html).not.toContain("Porter");
    expect(html).not.toContain("GPS");
  });

  it("never promises courier GPS on an active dine-in order", () => {
    const html = renderToStaticMarkup(<OrderHistoryCard order={makeOrder("dinein")} />);
    expect(html).not.toContain("live tracking");
    // Honest replacement action instead of a dead courier promise.
    expect(html).toContain("View status");
  });

  it("never promises courier GPS on an active takeaway order", () => {
    const html = renderToStaticMarkup(<OrderHistoryCard order={makeOrder("takeaway")} />);
    expect(html).not.toContain("live tracking");
    expect(html).toContain("View status");
  });

  it("offers Reorder instead of tracking for a terminal order", () => {
    const html = renderToStaticMarkup(<OrderHistoryCard order={makeOrder("delivery", true)} />);
    expect(html).not.toContain("Live Porter GPS");
    expect(html).toContain("Reorder");
  });
});

// W19-R1 F03: a FAILED order is terminal but not a success, and only a
// completed meal may ask for a rating.
describe("terminal tone and rating eligibility follow the status kind", () => {
  it("renders a FAILED order with the error tone and no rating form", () => {
    const order = makeOrder("delivery") as unknown as Record<string, any>;
    order.status = { code: "FAILED", label: "Failed", kind: "failed", terminal: true };
    order.payment = { method: "online", status: "failed" };
    const html = renderToStaticMarkup(<OrderHistoryCard order={order as unknown as Order} />);
    expect(html).toContain("bg-error/10");
    expect(html).not.toContain("bg-success/10");
    expect(html).not.toContain("How was your meal?");
  });

  it("keeps the rating form for a DELIVERED order", () => {
    const html = renderToStaticMarkup(<OrderHistoryCard order={makeOrder("delivery", true)} />);
    expect(html).toContain("How was your meal?");
  });
});

/**
 * ordersService.quarantine only requires `status.kind`; a legacy doc can reach
 * the list with no `status.code`. `order.status.code.includes(...)` threw on
 * that doc and took the whole history screen down with it.
 */
describe("malformed status cannot crash the history card", () => {
  const codelessOrder = () => {
    const order = makeOrder("delivery", true) as unknown as Record<string, any>;
    order.status = { label: "Delivered", kind: "completed", terminal: true };
    return order as unknown as Order;
  };

  it("renders a code-less status without throwing", () => {
    expect(() => renderToStaticMarkup(<OrderHistoryCard order={codelessOrder()} />)).not.toThrow();
  });

  it("falls back to a readable status label when both code and label are missing", () => {
    const order = makeOrder("delivery", true) as unknown as Record<string, any>;
    order.status = { kind: "completed", terminal: true };
    const html = renderToStaticMarkup(<OrderHistoryCard order={order as unknown as Order} />);
    expect(html).toContain("Status unavailable");
    expect(html).not.toContain("undefined");
  });

  it("renders a status-less order without throwing (W14-R1-F01)", () => {
    // A cached legacy/malformed doc can arrive with no `status` at all; the
    // card read `order.status.terminal` and took the history screen down.
    const order = makeOrder("delivery") as unknown as Record<string, any>;
    order.status = undefined;
    const html = renderToStaticMarkup(<OrderHistoryCard order={order as unknown as Order} />);
    expect(html).toContain("#BG1234");
    expect(html).toContain("Status unavailable");
    expect(html).not.toContain("undefined");
  });

  it("renders an id-less row with a placeholder short code (W16-R1-F03)", () => {
    // Persisted rows used to be trusted with no id; `order.id.slice` then
    // threw. The fallback chain must tolerate both id and shortCode missing.
    const order = makeOrder("delivery") as unknown as Record<string, any>;
    order.id = undefined;
    order.shortCode = undefined;
    const html = renderToStaticMarkup(<OrderHistoryCard order={order as unknown as Order} />);
    expect(html).toContain("#Order");
    expect(html).not.toContain("undefined");
  });

  it("renders the catalog label for a paid order with a legacy flat-string status (W17-R1-F04)", () => {
    // displayOrderStatus used to return the raw string here; reading `.label`
    // off it fell back to "Status unavailable" on the history card.
    const order = makeOrder("delivery") as unknown as Record<string, any>;
    order.status = "PREPARING";
    order.payment = { method: "online", status: "paid" };
    const html = renderToStaticMarkup(<OrderHistoryCard order={order as unknown as Order} />);
    expect(html).toContain("Preparing your order");
    expect(html).not.toContain("Status unavailable");
  });
});

// W18-R1-F04: Firestore doubles can be NaN/Infinity; Intl formatted those as
// "₹NaN"/"₹∞" as if they were money.
describe("money rendering is finite-only", () => {
  it("withholds a non-finite grand total and omits unrenderable line prices", () => {
    const order = makeOrder("delivery", true) as unknown as Record<string, any>;
    order.totals = { grandTotal: Number.NaN };
    order.items = [
      { name: "Bad Price Burger", quantity: 2, unitPrice: Number.POSITIVE_INFINITY },
      { name: "Good Price Burger", quantity: 2, unitPrice: 149 },
    ];
    const html = renderToStaticMarkup(<OrderHistoryCard order={order as unknown as Order} />);
    expect(html).toContain("Total unavailable");
    // The finite line keeps its exact previous math and format.
    expect(html).toContain("₹298.00");
    expect(html).not.toContain("NaN");
    expect(html).not.toContain("∞");
  });

  it("renders a finite grand total unchanged", () => {
    const html = renderToStaticMarkup(<OrderHistoryCard order={makeOrder("delivery", true)} />);
    expect(html).toContain("₹299.00");
  });
});

// W25-R1 F01: `new Date(garbage).toLocaleDateString()` does not throw - it
// paints the literal "Invalid Date" - so the old try/catch never protected
// the header. Garbage is omitted; a valid ISO timestamp formats as before.
describe("placedAt rendering is safe", () => {
  it("omits an unparsable placedAt instead of rendering Invalid Date", () => {
    const order = makeOrder("delivery") as unknown as Record<string, any>;
    order.placedAt = "not-a-date";
    const html = renderToStaticMarkup(<OrderHistoryCard order={order as unknown as Order} />);
    expect(html).not.toContain("Invalid Date");
    expect(html).not.toContain("not-a-date");
  });

  it("keeps the formatted date for a valid ISO placedAt", () => {
    const placedAt = "2026-12-01T10:30:00.000Z";
    const order = makeOrder("delivery") as unknown as Record<string, any>;
    order.placedAt = placedAt;
    const html = renderToStaticMarkup(<OrderHistoryCard order={order as unknown as Order} />);
    const expected = new Date(placedAt).toLocaleDateString("en-IN", {
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
    });
    expect(expected).not.toBe("");
    expect(html).toContain(expected);
  });
});
