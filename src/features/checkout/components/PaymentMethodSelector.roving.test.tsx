/** @vitest-environment jsdom */
/**
 * Lane 4 (keyboard semantics) — PaymentMethodSelector radiogroup.
 *
 * Pre-fix both payment options are Tab stops and Arrow keys do nothing.
 * Fixed: a single tab stop with APG arrow navigation over the existing
 * `selectedMethod` model. A blocked (aria-disabled) cash tender is skipped by
 * arrows and — while unselected — stays out of the tab order; its reason and
 * click guard are unchanged.
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/core/services/haptics", () => ({
  HapticService: { selection: vi.fn(), impact: vi.fn() },
}));

import { PaymentMethodSelector } from "./PaymentMethodSelector";
import type { PaymentMethod } from "@/features/payments/models";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;
let host: HTMLDivElement | null = null;

const onSelectMethod = vi.fn();

function Controlled({
  initial,
  cashDisabledReason = null,
}: {
  initial: PaymentMethod;
  cashDisabledReason?: string | null;
}) {
  const [method, setMethod] = React.useState<PaymentMethod>(initial);
  return (
    <PaymentMethodSelector
      selectedMethod={method}
      onSelectMethod={(next) => {
        onSelectMethod(next);
        setMethod(next);
      }}
      cashDisabledReason={cashDisabledReason}
    />
  );
}

async function mount(initial: PaymentMethod, cashDisabledReason: string | null = null) {
  onSelectMethod.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<Controlled initial={initial} cashDisabledReason={cashDisabledReason} />);
  });
  await act(async () => {});
}

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  host = null;
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

const radios = () => Array.from(host!.querySelectorAll<HTMLButtonElement>('button[role="radio"]'));

async function pressFocused(key: string) {
  const target = document.activeElement;
  if (!target) throw new Error("nothing is focused");
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
  await act(async () => {});
}

describe("PaymentMethodSelector roving radiogroup", () => {
  it("exposes exactly one tab stop at the selected method and selects nothing on mount", async () => {
    await mount("upi");
    expect(radios().length).toBe(2);
    expect(radios().map((radio) => radio.tabIndex)).toEqual([0, -1]);
    expect(onSelectMethod).not.toHaveBeenCalled();
  });

  it("ArrowDown selects cash and moves focus; ArrowUp returns to online", async () => {
    await mount("upi");
    radios()[0].focus();
    await pressFocused("ArrowDown");
    expect(onSelectMethod).toHaveBeenCalledWith("cash");
    expect(document.activeElement).toBe(radios()[1]);
    expect(radios()[1].getAttribute("aria-checked")).toBe("true");
    await pressFocused("ArrowUp");
    expect(onSelectMethod).toHaveBeenLastCalledWith("upi");
    expect(document.activeElement).toBe(radios()[0]);
  });

  it("Home/End jump to the first/last options", async () => {
    await mount("cash");
    expect(radios().map((radio) => radio.tabIndex)).toEqual([-1, 0]);
    radios()[1].focus();
    await pressFocused("Home");
    expect(onSelectMethod).toHaveBeenLastCalledWith("upi");
    expect(document.activeElement).toBe(radios()[0]);
    await pressFocused("End");
    expect(onSelectMethod).toHaveBeenLastCalledWith("cash");
    expect(document.activeElement).toBe(radios()[1]);
  });

  it("skips a blocked cash tender in both directions and keeps it out of the tab order", async () => {
    const reason = "Cash is not offered on this outlet right now.";
    await mount("upi", reason);
    const [online, cash] = radios();
    expect(cash.getAttribute("aria-disabled")).toBe("true");
    expect(cash.getAttribute("aria-describedby")).toBeTruthy();
    expect(online.tabIndex).toBe(0);
    expect(cash.tabIndex).toBe(-1);

    online.focus();
    await pressFocused("ArrowDown");
    // Only online is enabled: arrows wrap back without ever selecting cash.
    expect(onSelectMethod).toHaveBeenLastCalledWith("upi");
    expect(document.activeElement).toBe(online);
    expect(cash.getAttribute("aria-checked")).toBe("false");
    await pressFocused("End");
    expect(document.activeElement).toBe(online);
  });

  it("click still selects the enabled option", async () => {
    await mount("upi");
    await act(async () => {
      radios()[1].click();
    });
    expect(onSelectMethod).toHaveBeenCalledWith("cash");
  });
});

describe("PaymentMethodSelector blocked reason at group level", () => {
  const reason = "Cash is not offered on this outlet right now.";

  it("exposes the blocked cash reason in the radiogroup's accessible description", async () => {
    await mount("upi", reason);
    const group = host!.querySelector('[role="radiogroup"]');
    expect(group).not.toBeNull();
    const describedBy = group!.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    const description = (describedBy ?? "")
      .split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent ?? "")
      .join(" ");
    expect(description).toContain(reason);

    // The option itself is unchanged: still rendered, still blocked, still guarded.
    const cash = radios()[1];
    expect(cash.getAttribute("aria-disabled")).toBe("true");
    expect(document.getElementById("payment-method-cash-reason")?.textContent).toContain(reason);
  });

  it("carries no group description when nothing is blocked", async () => {
    await mount("upi");
    expect(host!.querySelector('[role="radiogroup"]')!.getAttribute("aria-describedby")).toBeNull();
  });
});
