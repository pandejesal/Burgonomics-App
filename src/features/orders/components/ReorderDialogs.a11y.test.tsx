/** @vitest-environment jsdom */
/**
 * P2 a11y: both reorder dialogs are `aria-modal`, so they must enter focus,
 * trap Tab, close on Escape (dismiss/cancel respectively) and return focus
 * to the opener — via the shared `useDialogA11y` pattern.
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

import { ReorderDialogs } from "./ReorderDialogs";
import type { ReorderConfirmation } from "../hooks/useReorderItems";

let host: HTMLDivElement;
let root: Root;

const closed: { isOpen: boolean; unavailableItems: string[] } = {
  isOpen: false,
  unavailableItems: [],
};
const openOutOfStock: { isOpen: boolean; unavailableItems: string[] } = {
  isOpen: true,
  unavailableItems: ["Smash Burger is sold out"],
};
const confirmation: ReorderConfirmation = {
  replacesCart: false,
  storeName: "Indiranagar",
  priceChanges: [{ name: "Smash Burger", previousUnitPrice: 24900, nextUnitPrice: 27900 }],
  afterUnavailableReview: false,
};

function Harness({
  outOfStockModal = closed,
  pendingConfirmation = null,
  busy = false,
  callbacks,
}: {
  outOfStockModal?: typeof closed;
  pendingConfirmation?: ReorderConfirmation | null;
  busy?: boolean;
  callbacks: {
    onConfirmRemaining: () => void;
    onDismissOutOfStock: () => void;
    onConfirm: () => void;
    onCancel: () => void;
  };
}) {
  return (
    <>
      <button type="button" id="opener">
        Reorder
      </button>
      <ReorderDialogs
        outOfStockModal={outOfStockModal}
        pendingConfirmation={pendingConfirmation}
        busy={busy}
        {...callbacks}
      />
    </>
  );
}

const makeCallbacks = () => ({
  onConfirmRemaining: vi.fn(),
  onDismissOutOfStock: vi.fn(),
  onConfirm: vi.fn(),
  onCancel: vi.fn(),
});

async function mount(ui: React.ReactElement) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(ui));
  await act(async () => {});
}

async function rerender(ui: React.ReactElement) {
  await act(async () => root.render(ui));
  await act(async () => {});
}

afterEach(async () => {
  if (root) await act(async () => root.unmount());
  document.body.innerHTML = "";
  document.body.style.overflow = "";
  document.documentElement.style.overflow = "";
});

const dialog = () => document.body.querySelector('[role="dialog"]');
const dialogButtons = () =>
  Array.from(dialog()?.querySelectorAll("button") ?? []) as HTMLButtonElement[];
const opener = () => document.getElementById("opener") as HTMLButtonElement;

async function keydown(key: string, shiftKey = false) {
  await act(async () => {
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true }),
    );
  });
}

describe("ReorderDialogs a11y", () => {
  it("moves focus into the out-of-stock dialog, traps Tab, and returns focus on close", async () => {
    const callbacks = makeCallbacks();
    await mount(<Harness callbacks={callbacks} />);
    opener().focus();
    expect(document.activeElement).toBe(opener());

    await rerender(<Harness outOfStockModal={openOutOfStock} callbacks={callbacks} />);
    const [cancel, confirmRemaining] = dialogButtons();
    expect(dialog()).not.toBeNull();
    expect(document.activeElement).toBe(cancel);

    // Tab wraps last -> first; Shift+Tab wraps first -> last.
    confirmRemaining.focus();
    await keydown("Tab");
    expect(document.activeElement).toBe(cancel);
    await keydown("Tab", true);
    expect(document.activeElement).toBe(confirmRemaining);

    await rerender(<Harness callbacks={callbacks} />);
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(opener());
  });

  it("Escape dismisses the out-of-stock dialog without confirming the rest", async () => {
    const callbacks = makeCallbacks();
    await mount(<Harness outOfStockModal={openOutOfStock} callbacks={callbacks} />);

    await keydown("Escape");

    expect(callbacks.onDismissOutOfStock).toHaveBeenCalledTimes(1);
    expect(callbacks.onConfirmRemaining).not.toHaveBeenCalled();
  });

  it("Escape cancels the price-confirmation dialog without adding to cart", async () => {
    const callbacks = makeCallbacks();
    await mount(<Harness pendingConfirmation={confirmation} callbacks={callbacks} />);
    expect(dialogButtons()[0].textContent).toContain("Cancel");
    expect(document.activeElement).toBe(dialogButtons()[0]);

    await keydown("Escape");

    expect(callbacks.onCancel).toHaveBeenCalledTimes(1);
    expect(callbacks.onConfirm).not.toHaveBeenCalled();
  });

  it("moves focus into the confirmation dialog when it replaces the out-of-stock review", async () => {
    const callbacks = makeCallbacks();
    await mount(<Harness outOfStockModal={openOutOfStock} callbacks={callbacks} />);
    expect(document.activeElement).toBe(dialogButtons()[0]);

    await rerender(
      <Harness
        outOfStockModal={openOutOfStock}
        pendingConfirmation={confirmation}
        callbacks={callbacks}
      />,
    );

    expect(dialog()?.getAttribute("aria-labelledby")).toBe("reorder-confirm-title");
    expect(document.activeElement).toBe(dialogButtons()[0]);
    await keydown("Escape");
    expect(callbacks.onCancel).toHaveBeenCalledTimes(1);
    expect(callbacks.onDismissOutOfStock).not.toHaveBeenCalled();
  });

  it("ignores Escape while busy, matching the disabled actions", async () => {
    const callbacks = makeCallbacks();
    await mount(<Harness pendingConfirmation={confirmation} busy callbacks={callbacks} />);

    await keydown("Escape");

    expect(callbacks.onCancel).not.toHaveBeenCalled();
  });
});
