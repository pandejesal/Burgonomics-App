/** @vitest-environment jsdom */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

import { InvoiceDownloadButton } from "./InvoiceDownloadButton";
import type { Order } from "../models";

const buildOrder = () =>
  ({
    id: "ord_invoice_popup",
    shortCode: "BG-POP1",
    status: { code: "DELIVERED", label: "Delivered", kind: "completed", terminal: true },
    fulfillment: "delivery",
    store: { id: "s1", name: "Burgonomics CG Road" },
    items: [{ name: "Hero Burger", quantity: 1, unitPrice: 199 }],
    totals: { subtotal: 199, taxes: 0, grandTotal: 199 },
    payment: { method: "online", label: "Paid Online", status: "paid" },
    placedAt: new Date("2026-10-20T10:00:00Z").toISOString(),
  }) as unknown as Order;

let container: HTMLDivElement;
let root: Root;

async function mount(order: Order, variant?: "button" | "icon") {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(<InvoiceDownloadButton order={order} variant={variant} />);
  });
  return container.querySelector("button")!;
}

describe("InvoiceDownloadButton — popup blocked / generation failure", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
  });

  afterEach(async () => {
    await act(async () => {
      vi.runAllTimers();
    });
    await act(async () => {
      root?.unmount();
    });
    container?.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("tells the customer when the popup is blocked instead of silently doing nothing", async () => {
    vi.spyOn(window, "open").mockReturnValue(null);
    const button = await mount(buildOrder());

    await act(async () => {
      button.click();
    });

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("popup blocker");
    expect(button.disabled).toBe(true);

    await act(async () => {
      vi.runAllTimers();
    });
    expect(button.disabled).toBe(false);
  });

  it("closes the blank tab and re-enables the button when generation throws", async () => {
    const close = vi.fn();
    const write = vi.fn();
    vi.spyOn(window, "open").mockReturnValue({
      close,
      document: { open: vi.fn(), write, close: vi.fn() },
    } as unknown as Window);

    // Corrupt order: no id and no shortCode, so the short-code fallback throws.
    const corrupt = { ...buildOrder(), id: undefined, shortCode: undefined } as unknown as Order;
    const button = await mount(corrupt);

    await act(async () => {
      button.click();
    });

    expect(write).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Could not prepare your receipt",
    );

    await act(async () => {
      vi.runAllTimers();
    });
    expect(button.disabled).toBe(false);
  });

  it("gives the icon-only button an accessible name", async () => {
    vi.spyOn(window, "open").mockReturnValue(null);
    const button = await mount(buildOrder(), "icon");

    expect(button.getAttribute("aria-label")).toBe("Download order receipt");
  });
});
