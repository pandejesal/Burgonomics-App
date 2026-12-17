/** @vitest-environment jsdom */
/**
 * Receipt tax note (GST audit finding 5).
 *
 * The footer sentence describes the ORDER's tax model:
 *  - exclusive (GST added at checkout) → "GST (5%) is added at checkout…"
 *  - legacy inclusive (no taxModel) → "GST is already included…"
 *
 * It must NOT be inferred from whether a breakdown row was printed: an
 * exclusive order whose rows were withheld (failed/absent fresh read) still
 * owes the added-GST note.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

import { InvoiceDownloadButton } from "./InvoiceDownloadButton";
import type { Order } from "../models";

const ADDED_NOTE = "GST (5%) is added at checkout, including on the packaging fee.";
const INCLUDED_NOTE = "GST is already included in item prices and is not added again.";

const common = {
  id: "ord_invoice_gst",
  shortCode: "BG-IGST",
  status: { code: "DELIVERED", label: "Delivered", kind: "completed", terminal: true },
  fulfillment: "takeaway",
  store: {
    id: "s1",
    name: "Burgonomics CG Road",
    address: "Satellite, Ahmedabad",
    phone: "+91 98250 88991",
  },
  placedAt: new Date("2026-12-01T10:00:00Z").toISOString(),
};

const stamp = (paise: number) => ({
  kind: "capture",
  paise,
  stampedAtMs: 1763800000000,
  by: "server",
});

/** New-order shape: ₹100 food + ₹15 packaging, GST ADDED → ₹120.75. */
const exclusiveOrder = () =>
  ({
    ...common,
    items: [{ name: "Hero Burger", quantity: 1, unitPrice: 100 }],
    totals: {
      subtotal: 100,
      taxes: 5.75,
      foodGst: 5,
      packagingGst: 0.75,
      taxModel: "exclusive",
      packingFee: 15,
      deliveryFee: 0,
      grandTotal: 120.75,
    },
    pricing: {
      foodSubtotal: 100,
      discount: 0,
      loyaltyDiscount: 0,
      packagingFee: 15,
      deliveryFee: 0,
      gst: 5.75,
      foodGst: 5,
      packagingGst: 0.75,
      taxModel: "exclusive",
      grandTotal: 120.75,
    },
    payment: {
      method: "online",
      label: "Paid Online",
      status: "paid",
      capturedAmountPaise: 12075,
    },
    receiptEvidence: stamp(12075),
  }) as unknown as Order;

/** Pre-switch order: GST inside the prices, no taxModel anywhere. */
const legacyOrder = () =>
  ({
    ...common,
    items: [{ name: "Hero Burger", quantity: 1, unitPrice: 199 }],
    totals: { subtotal: 199, taxes: 9.48, packingFee: 0, deliveryFee: 0, grandTotal: 199 },
    payment: { method: "upi", label: "Paid Online", status: "paid" },
  }) as unknown as Order;

async function captureReceipt(
  order: Order,
  refreshBeforePrint?: (order: Order) => Promise<Order | null>,
): Promise<string> {
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  let written = "";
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

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <InvoiceDownloadButton order={order} refreshBeforePrint={refreshBeforePrint} />,
    );
  });
  const button = container.querySelector("button");
  expect(button).toBeTruthy();
  await act(async () => {
    button!.click();
  });
  await act(async () => {
    vi.runAllTimers();
  });
  await act(async () => {
    root.unmount();
  });
  container.remove();
  vi.useRealTimers();
  return written;
}

describe("InvoiceDownloadButton — the tax note follows the tax MODEL", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("states GST was ADDED on an exclusive receipt whose rows reconcile", async () => {
    const html = await captureReceipt(exclusiveOrder());

    expect(html).toContain(ADDED_NOTE);
    expect(html).not.toContain(INCLUDED_NOTE);
  });

  it("keeps the ADDED note on an exclusive receipt whose rows are withheld", async () => {
    // A failed owner-scoped fresh read withholds every money claim/row; the tax
    // model is still stamped on the document, so the note must not fall back to
    // "already included".
    const html = await captureReceipt(exclusiveOrder(), async () => null);

    expect(html).toContain("Payment status unconfirmed");
    // Rows are withheld, but the tax model is still stamped on the document:
    // the note must NOT fall back to "already included" just because the rows
    // are empty (the old defect).
    expect(html).toContain(ADDED_NOTE);
    expect(html).not.toContain(INCLUDED_NOTE);
  });

  it("states GST was already INCLUDED on a legacy inclusive receipt", async () => {
    const html = await captureReceipt(legacyOrder());

    expect(html).toContain(INCLUDED_NOTE);
    expect(html).not.toContain(ADDED_NOTE);
  });
});
