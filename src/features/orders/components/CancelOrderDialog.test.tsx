/** @vitest-environment jsdom */
/**
 * Review lane 5, finding 3 — destructive cancels go through one shared
 * accessible dialog, never `window.confirm()`. Pins: role=dialog with a
 * labelled title/description, cancel + confirm actions, and Escape cancelling.
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

import {
  CancelOrderDialog,
  CANCEL_COUNTER_UPI_ORDER_COPY,
  CANCEL_PAID_ORDER_COPY,
  CANCEL_UNPAID_ORDER_COPY,
} from "./CancelOrderDialog";
import { COUNTER_UPI_RETURN_PENDING_COPY } from "@/features/orders/utils/refundCopy";

let host: HTMLDivElement;
let root: Root;

async function mount(ui: React.ReactElement) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(ui));
  await act(async () => {});
}

afterEach(async () => {
  if (root) await act(async () => root.unmount());
  document.body.innerHTML = "";
});

const dialog = () => document.body.querySelector('[role="dialog"]');

function buttonsInDialog(): HTMLButtonElement[] {
  return Array.from(dialog()?.querySelectorAll("button") ?? []) as HTMLButtonElement[];
}

describe("CancelOrderDialog", () => {
  it("renders an accessible dialog with the shared unpaid copy", async () => {
    const onOpenChange = vi.fn();
    await mount(<CancelOrderDialog open onOpenChange={onOpenChange} onConfirm={vi.fn()} />);

    const el = dialog();
    expect(el, "role=dialog renders").not.toBeNull();
    // Labelled title + description (Radix wires aria-labelledby/describedby).
    const titleId = el!.getAttribute("aria-labelledby");
    const descriptionId = el!.getAttribute("aria-describedby");
    expect(titleId, "labelled title").toBeTruthy();
    expect(descriptionId, "labelled description").toBeTruthy();
    expect(document.getElementById(titleId!)?.textContent).toContain(
      CANCEL_UNPAID_ORDER_COPY.title,
    );
    expect(document.getElementById(descriptionId!)?.textContent).toContain(
      CANCEL_UNPAID_ORDER_COPY.description,
    );
    expect(el!.textContent).toContain(CANCEL_UNPAID_ORDER_COPY.confirmLabel);
    expect(el!.textContent).toContain(CANCEL_UNPAID_ORDER_COPY.cancelLabel);
  });

  it("uses the store-confirmed refund copy for a paid online order", async () => {
    await mount(<CancelOrderDialog open onOpenChange={vi.fn()} onConfirm={vi.fn()} paid />);

    expect(dialog()?.textContent).toContain(CANCEL_PAID_ORDER_COPY.title);
    expect(dialog()?.textContent).toContain(
      "Your payment will be refunded once the store confirms",
    );
    expect(dialog()?.textContent).toContain(CANCEL_PAID_ORDER_COPY.description);
    expect(dialog()?.textContent).not.toMatch(/free of charge/i);
  });

  it("uses the counter-return copy for a counter-UPI tender", async () => {
    await mount(
      <CancelOrderDialog open onOpenChange={vi.fn()} onConfirm={vi.fn()} paid counterUpi />,
    );

    expect(dialog()?.textContent).toContain(CANCEL_COUNTER_UPI_ORDER_COPY.description);
    expect(dialog()?.textContent).toContain(COUNTER_UPI_RETURN_PENDING_COPY);
    expect(dialog()?.textContent).not.toMatch(/refund|bank|card|upi app|₹/i);
  });

  it("confirm runs the action exactly once", async () => {
    const onConfirm = vi.fn();
    const onOpenChange = vi.fn();
    await mount(<CancelOrderDialog open onOpenChange={onOpenChange} onConfirm={onConfirm} />);

    const confirm = buttonsInDialog().find(
      (b) => b.textContent?.trim() === CANCEL_UNPAID_ORDER_COPY.confirmLabel,
    );
    expect(confirm, "confirm button").toBeTruthy();
    await act(async () => confirm!.click());

    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("cancel closes without running the action", async () => {
    const onConfirm = vi.fn();
    const onOpenChange = vi.fn();
    await mount(<CancelOrderDialog open onOpenChange={onOpenChange} onConfirm={onConfirm} />);

    const cancel = buttonsInDialog().find(
      (b) => b.textContent?.trim() === CANCEL_UNPAID_ORDER_COPY.cancelLabel,
    );
    expect(cancel, "cancel button").toBeTruthy();
    await act(async () => cancel!.click());

    expect(onConfirm).not.toHaveBeenCalled();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("Escape cancels without running the action", async () => {
    const onConfirm = vi.fn();
    const onOpenChange = vi.fn();
    await mount(<CancelOrderDialog open onOpenChange={onOpenChange} onConfirm={onConfirm} />);

    expect(dialog()).not.toBeNull();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    expect(onConfirm).not.toHaveBeenCalled();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("renders nothing when closed", async () => {
    await mount(<CancelOrderDialog open={false} onOpenChange={vi.fn()} onConfirm={vi.fn()} />);
    expect(dialog()).toBeNull();
  });
});
