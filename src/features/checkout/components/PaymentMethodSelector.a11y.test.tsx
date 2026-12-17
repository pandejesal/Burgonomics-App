/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/core/services/haptics", () => ({
  HapticService: { selection: vi.fn(), impact: vi.fn() },
}));

import { PaymentMethodSelector } from "./PaymentMethodSelector";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;
let host: HTMLDivElement | null = null;

async function mount(ui: React.ReactElement) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(ui));
  await act(async () => {});
}

function cashOption(): HTMLButtonElement {
  const options = Array.from(host!.querySelectorAll<HTMLButtonElement>('button[role="radio"]'));
  const cash = options.find((button) =>
    /cash on delivery|pay at pickup counter|pay at dine-in counter/i.test(button.textContent ?? ""),
  );
  if (!cash) throw new Error("cash payment option is not rendered");
  return cash;
}

function describedByText(button: HTMLButtonElement): string | null {
  const id = button.getAttribute("aria-describedby");
  if (!id) return null;
  return document.getElementById(id)?.textContent ?? null;
}

beforeEach(() => {
  document.body.innerHTML = "";
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  host = null;
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("PaymentMethodSelector blocked cash tender", () => {
  const reason = "Cash is not offered on this outlet right now.";

  it("keeps the blocked option perceivable with its reason outside the tab order", async () => {
    await mount(
      <PaymentMethodSelector
        selectedMethod="upi"
        onSelectMethod={() => {}}
        cashDisabledReason={reason}
      />,
    );
    const options = Array.from(host!.querySelectorAll<HTMLButtonElement>('button[role="radio"]'));
    const online = options[0];
    const cash = cashOption();

    // Roving tabindex (lane 4): the single tab stop sits on the selected
    // option. A blocked, unselected tender is skipped by Tab and arrows but
    // stays rendered with its reason, so SR browse mode still announces why
    // cash is gone.
    expect(online.tabIndex).toBe(0);
    expect(cash.tabIndex).toBe(-1);
    expect(cash.disabled).toBe(false);

    // The block is announced instead of merely titled.
    expect(cash.getAttribute("aria-disabled")).toBe("true");
    expect(cash.hasAttribute("title")).toBe(false);
    const describedBy = cash.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(describedByText(cash)).toContain(reason);
  });

  it("cannot be selected by click or keyboard activation while blocked", async () => {
    const onSelect = vi.fn();
    await mount(
      <PaymentMethodSelector
        selectedMethod="upi"
        onSelectMethod={onSelect}
        cashDisabledReason={reason}
      />,
    );
    const cash = cashOption();

    // Mouse/touch activation.
    await act(async () => cash.click());
    expect(onSelect).not.toHaveBeenCalled();
    expect(cash.getAttribute("aria-checked")).toBe("false");

    // Keyboard activation dispatches a click on a native button; the same
    // guard must refuse it (jsdom does not synthesize the click, so the
    // click path above is the behavioural proof).
    cash.focus();
    cash.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await act(async () => {});
    expect(onSelect).not.toHaveBeenCalled();
    expect(cash.getAttribute("aria-checked")).toBe("false");
  });

  it("leaves the healthy option unchanged: selectable, no block semantics", async () => {
    const onSelect = vi.fn();
    await mount(<PaymentMethodSelector selectedMethod="upi" onSelectMethod={onSelect} />);
    const cash = cashOption();

    expect(cash.disabled).toBe(false);
    expect(cash.getAttribute("aria-disabled")).toBeNull();
    expect(cash.getAttribute("aria-describedby")).toBeNull();

    await act(async () => cash.click());
    expect(onSelect).toHaveBeenCalledWith("cash");
  });

  it("states a payment fact instead of an unprovable '100% secure' claim", async () => {
    // W5-R1-F4: "100% Secure Checkout" promised something no one can prove.
    // The strip now names the processor, matching SecurePaymentBadge.
    await mount(<PaymentMethodSelector selectedMethod="upi" onSelectMethod={() => {}} />);
    const text = host!.textContent ?? "";

    expect(text).toContain("Payments processed by Razorpay");
    expect(text).not.toMatch(/100%\s*secure/i);
  });
});
