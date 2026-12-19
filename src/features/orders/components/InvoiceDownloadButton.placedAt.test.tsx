/** @vitest-environment jsdom */
/**
 * W25-R1 F01: the receipt printed `new Date(placedAt).toLocaleString()` inside
 * a try/catch, but an invalid Date does not throw - it prints the literal
 * "Invalid Date" onto the receipt. An unparsable placedAt must now omit the
 * date line entirely, while a valid ISO timestamp formats exactly as before.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

import { InvoiceDownloadButton } from "./InvoiceDownloadButton";
import type { Order } from "../models";

const buildOrder = (placedAt: unknown) =>
  ({
    id: "ord_invoice_date",
    shortCode: "BG-DATE1",
    status: { code: "DELIVERED", label: "Delivered", kind: "completed", terminal: true },
    fulfillment: "delivery",
    store: { id: "s1", name: "Burgonomics CG Road" },
    items: [{ name: "Hero Burger", quantity: 1, unitPrice: 199 }],
    totals: { subtotal: 199, taxes: 0, grandTotal: 199 },
    payment: { method: "online", label: "Paid Online", status: "paid" },
    placedAt,
  }) as unknown as Order;

let container: HTMLDivElement;
let root: Root;
let written = "";

beforeEach(() => {
  written = "";
  vi.spyOn(window, "open").mockReturnValue({
    document: {
      open: vi.fn(),
      write: (html: string) => {
        written += html;
      },
      close: vi.fn(),
    },
  } as unknown as Window);
  vi.spyOn(window, "print").mockImplementation(() => {});
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  vi.restoreAllMocks();
});

async function renderAndClick(order: Order) {
  await act(async () => {
    root.render(<InvoiceDownloadButton order={order} />);
  });
  await act(async () => {
    container.querySelector("button")!.click();
  });
}

describe("InvoiceDownloadButton placedAt rendering is safe", () => {
  it("omits the date line for an unparsable placedAt instead of rendering Invalid Date", async () => {
    await renderAndClick(buildOrder("not-a-date"));
    expect(written).not.toBe("");
    expect(written).not.toContain("Invalid Date");
    expect(written).not.toContain("not-a-date");
    expect(written).not.toContain("Date & Time:");
  });

  it("keeps the formatted date line for a valid ISO placedAt", async () => {
    const placedAt = "2026-12-01T10:30:00.000Z";
    await renderAndClick(buildOrder(placedAt));
    const expected = new Date(placedAt).toLocaleString("en-IN", {
      dateStyle: "medium",
      timeStyle: "short",
    });
    expect(expected).not.toBe("");
    expect(written).toContain("Date & Time:");
    expect(written).toContain(expected);
  });
});
