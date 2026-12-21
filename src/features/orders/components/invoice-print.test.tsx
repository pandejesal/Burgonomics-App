/** @vitest-environment jsdom */
/**
 * A6-c11 item 5 + P2-2 (2026-12-21 customer audit).
 *
 * A6-c11 item 5: on Android `window.print()` is a documented NO-OP in a plain
 * WebView, so the receipt popup prefers the `BurgonomicsPrint` JavascriptInterface
 * the shell injects (Android PrintManager) and keeps `window.print()` only as
 * the web fallback.
 *
 * P2-2: the popup's inline `<script>` and `onclick=` were blocked by the app CSP
 * (`script-src` without `'unsafe-inline'`), so the print button did nothing on the
 * hosted web build. The opener now wires the button with `addEventListener` and
 * the automatic print with a timer after `document.write`; the receipt ships no
 * inline script or handler at all.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

import {
  NATIVE_PRINT_BRIDGE,
  RECEIPT_PRINT_BUTTON_ID,
  printReceiptWindow,
  wireReceiptPrint,
} from "@/features/orders/utils/invoicePrint";
import { InvoiceDownloadButton } from "@/features/orders/components/InvoiceDownloadButton";
import type { Order } from "@/features/orders/models";

const ORDER = {
  id: "ord_invoice",
  shortCode: "BG-INV1",
  status: { code: "DELIVERED", label: "Delivered", kind: "completed", terminal: true },
  fulfillment: "delivery",
  store: { id: "s1", name: "Outlet", address: "Ahmedabad", phone: "9825088991" },
  items: [{ name: "Veg Burger", quantity: 1, unitPrice: 268 }],
  totals: { subtotal: 268, taxes: 12.76, grandTotal: 268 },
  pricing: { foodSubtotal: 268, grandTotal: 268 },
  payment: { method: "online", label: "Paid Online", status: "paid" },
  paymentChannel: "online",
  capturedAmountPaise: 26800,
  receiptEvidence: { kind: "capture", paise: 26800, stampedAtMs: Date.now(), by: "server" },
  placedAt: "2026-11-22T10:00:00Z",
} as unknown as Order;

type Popup = Window & {
  BurgonomicsPrint?: { print?: () => void };
  print: ReturnType<typeof vi.fn>;
};

/** A popup whose document really parses what the receipt writes into it. */
function installPopup(): Popup {
  const popupDoc = document.implementation.createHTMLDocument("receipt");
  const popup = {
    document: popupDoc,
    print: vi.fn(),
  } as unknown as Popup;
  vi.spyOn(window, "open").mockReturnValue(popup as unknown as Window);
  return popup;
}

async function renderAndDownload(): Promise<Popup> {
  const popup = installPopup();
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<InvoiceDownloadButton order={ORDER} />);
  });
  await act(async () => {
    container.querySelector("button")!.click();
  });
  await act(async () => {
    root.unmount();
  });
  container.remove();
  return popup;
}

describe("invoice print bridge (A6-c11 item 5, P2-2)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("names the native bridge the Android shell injects", () => {
    expect(NATIVE_PRINT_BRIDGE).toBe("BurgonomicsPrint");
  });

  it("prefers the native bridge over the no-op window.print()", () => {
    const bridgePrint = vi.fn();
    const webPrint = vi.fn();
    const popup = {
      BurgonomicsPrint: { print: bridgePrint },
      print: webPrint,
    } as unknown as Popup;

    expect(printReceiptWindow(popup)).toBe(true);
    expect(bridgePrint).toHaveBeenCalledTimes(1);
    expect(webPrint).not.toHaveBeenCalled();
  });

  it("falls back to window.print() only when no bridge is present (web)", () => {
    const webPrint = vi.fn();
    const popup = { print: webPrint } as unknown as Popup;

    expect(printReceiptWindow(popup)).toBe(true);
    expect(webPrint).toHaveBeenCalledTimes(1);
  });

  it("ships no inline script or onclick in the receipt (CSP blocks both)", async () => {
    const popup = await renderAndDownload();
    const html = popup.document.documentElement.outerHTML;

    expect(html).toContain(`id="${RECEIPT_PRINT_BUTTON_ID}"`);
    expect(html).not.toContain("<script");
    expect(html).not.toMatch(/\sonclick=/);
  });

  it("wires the popup print button with a DOM listener after document.write", async () => {
    const popup = await renderAndDownload();
    const bridgePrint = vi.fn();
    popup.BurgonomicsPrint = { print: bridgePrint };

    const button = popup.document.getElementById(RECEIPT_PRINT_BUTTON_ID);
    expect(button).toBeTruthy();
    button!.dispatchEvent(new Event("click"));

    expect(bridgePrint).toHaveBeenCalledTimes(1);
  });

  it("auto-prints the receipt through the bridge shortly after writing it", async () => {
    const popup = await renderAndDownload();
    const bridgePrint = vi.fn();
    popup.BurgonomicsPrint = { print: bridgePrint };

    act(() => {
      vi.advanceTimersByTime(400);
    });

    expect(bridgePrint).toHaveBeenCalledTimes(1);
  });

  it("can wire only the button without the automatic print", () => {
    const popupDoc = document.implementation.createHTMLDocument("receipt");
    popupDoc.body.innerHTML = `<button id="${RECEIPT_PRINT_BUTTON_ID}">Print</button>`;
    const bridgePrint = vi.fn();
    const popup = {
      document: popupDoc,
      print: vi.fn(),
      BurgonomicsPrint: { print: bridgePrint },
    } as unknown as Popup;

    wireReceiptPrint(popup, { autoPrintDelayMs: null });
    vi.runOnlyPendingTimers();
    expect(bridgePrint).not.toHaveBeenCalled();

    popupDoc.getElementById(RECEIPT_PRINT_BUTTON_ID)!.dispatchEvent(new Event("click"));
    expect(bridgePrint).toHaveBeenCalledTimes(1);
  });
});
