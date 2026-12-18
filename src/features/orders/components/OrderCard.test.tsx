/** @vitest-environment jsdom */
import { describe, it, expect, vi } from "vitest";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { OrderCard } from "./OrderCard";
import type { Order } from "../models";

// The card links through TanStack Router; mount it standalone with a stub
// that keeps the real anchor attributes (same approach as the history suite).
vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, params, children, ...rest }: any) => (
    <a href={`${String(to)}/${params?.orderId ?? ""}`} {...rest}>
      {children}
    </a>
  ),
}));

const makeOrder = (overrides: Record<string, unknown> = {}): Order =>
  ({
    id: "ord_card_1",
    shortCode: "BG-CARD1",
    status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
    fulfillment: "delivery",
    store: { name: "Burgonomics CG Road" },
    items: [{ name: "Smashed Burger", quantity: 2, unitPrice: 299 }],
    totals: { grandTotal: 598 },
    placedAt: new Date().toISOString(),
    ...overrides,
  }) as unknown as Order;

describe("OrderCard", () => {
  it("renders the repository status on the row", () => {
    const html = renderToStaticMarkup(<OrderCard order={makeOrder()} />);
    expect(html).toContain("Order BG-CARD1, Order placed");
    expect(html).toContain("Order placed");
    expect(html).toContain("Burgonomics CG Road");
  });

  it("renders a status-less order without throwing (W14-R1-F01)", () => {
    // A legacy/malformed doc can lack `status`: the aria-label read
    // `order.status.label` and the badge read `status.kind`.
    expect(() =>
      renderToStaticMarkup(<OrderCard order={makeOrder({ status: undefined })} />),
    ).not.toThrow();
    const html = renderToStaticMarkup(<OrderCard order={makeOrder({ status: undefined })} />);
    expect(html).toContain("Order BG-CARD1, Update in progress");
    expect(html).toContain("Update in progress");
    expect(html).not.toContain("undefined");
  });
});
