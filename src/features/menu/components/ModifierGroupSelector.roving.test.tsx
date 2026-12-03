/** @vitest-environment jsdom */
/**
 * Lane 4 (keyboard semantics) — ModifierGroupSelector single-select group.
 *
 * Pre-fix every modifier option is a Tab stop and Arrow keys do nothing,
 * while a single-select group announces itself as a `radiogroup`. Fixed: a
 * single tab stop with APG arrow navigation over the existing
 * `selectedOptionIds`/`onToggleOption` model. Out-of-stock (natively
 * disabled) options are skipped by arrows and stay out of the tab order.
 *
 * A multi-select group is role="group" with checkboxes, not a radiogroup:
 * every checkbox stays in the tab order and is left untouched.
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/core/services/haptics", () => ({
  HapticService: { selection: vi.fn(), impact: vi.fn() },
}));

import { ModifierGroupSelector } from "./ModifierGroupSelector";
import type { CustomizationGroup } from "../models";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;
let host: HTMLDivElement | null = null;

const singleGroup: CustomizationGroup = {
  id: "grp_bun",
  name: "Choose Bun",
  required: true,
  selection: "single",
  options: [
    { id: "opt_brioche", name: "Brioche Bun", priceDelta: 0 },
    { id: "opt_gluten", name: "Gluten-Free Bun", priceDelta: 40 },
    { id: "opt_charcoal", name: "Charcoal Bun", priceDelta: 30, outOfStock: true },
  ],
};

const multiGroup: CustomizationGroup = {
  id: "grp_cheese",
  name: "Toppings",
  selection: "multi",
  maxSelect: 3,
  options: [
    { id: "opt_cheddar", name: "Extra Cheddar", priceDelta: 35 },
    { id: "opt_jalapenos", name: "Pickled Jalapeños", priceDelta: 25 },
  ],
};

const onToggleOption = vi.fn();

function ControlledSingle({ initial }: { initial: string[] }) {
  const [selected, setSelected] = React.useState<string[]>(initial);
  return (
    <ModifierGroupSelector
      group={singleGroup}
      selectedOptionIds={selected}
      onToggleOption={(groupId, optionId) => {
        onToggleOption(groupId, optionId);
        // Single-select mirrors the route model: the toggled option becomes
        // the selection.
        setSelected([optionId]);
      }}
    />
  );
}

async function mountSingle(initial: string[]) {
  onToggleOption.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<ControlledSingle initial={initial} />);
  });
  await act(async () => {});
}

async function mountMulti() {
  onToggleOption.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(
      <ModifierGroupSelector
        group={multiGroup}
        selectedOptionIds={["opt_cheddar"]}
        onToggleOption={onToggleOption}
      />,
    );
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
const checkboxes = () =>
  Array.from(host!.querySelectorAll<HTMLButtonElement>('button[role="checkbox"]'));

async function pressFocused(key: string) {
  const target = document.activeElement;
  if (!target) throw new Error("nothing is focused");
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
  await act(async () => {});
}

describe("ModifierGroupSelector single-select roving radiogroup", () => {
  it("exposes exactly one tab stop at the selected option and toggles nothing on mount", async () => {
    await mountSingle(["opt_brioche"]);
    expect(radios().length).toBe(3);
    expect(radios().map((radio) => radio.tabIndex)).toEqual([0, -1, -1]);
    expect(radios()[2].disabled).toBe(true);
    expect(onToggleOption).not.toHaveBeenCalled();
  });

  it("ArrowDown selects the next option and moves focus to it", async () => {
    await mountSingle(["opt_brioche"]);
    radios()[0].focus();
    await pressFocused("ArrowDown");
    expect(onToggleOption).toHaveBeenCalledWith("grp_bun", "opt_gluten");
    expect(document.activeElement).toBe(radios()[1]);
    expect(radios()[1].getAttribute("aria-checked")).toBe("true");
  });

  it("ArrowUp wraps from the first option to the last enabled one, skipping out-of-stock", async () => {
    await mountSingle(["opt_brioche"]);
    radios()[0].focus();
    await pressFocused("ArrowUp");
    expect(onToggleOption).toHaveBeenCalledWith("grp_bun", "opt_gluten");
    expect(document.activeElement).toBe(radios()[1]);
  });

  it("End lands on the last enabled option, never the out-of-stock one; Home returns to the first", async () => {
    await mountSingle(["opt_brioche"]);
    radios()[0].focus();
    await pressFocused("End");
    expect(onToggleOption).toHaveBeenLastCalledWith("grp_bun", "opt_gluten");
    expect(document.activeElement).toBe(radios()[1]);
    await pressFocused("Home");
    expect(onToggleOption).toHaveBeenLastCalledWith("grp_bun", "opt_brioche");
    expect(document.activeElement).toBe(radios()[0]);
  });

  it("click still toggles the clicked option", async () => {
    await mountSingle(["opt_brioche"]);
    await act(async () => {
      radios()[1].click();
    });
    expect(onToggleOption).toHaveBeenCalledWith("grp_bun", "opt_gluten");
  });
});

describe("ModifierGroupSelector multi-select is not a radiogroup", () => {
  it("keeps every checkbox in the tab order with no roving behaviour", async () => {
    await mountMulti();
    expect(host!.querySelector('[role="radiogroup"]')).toBeNull();
    const options = checkboxes();
    expect(options.length).toBe(2);
    expect(options.map((option) => option.tabIndex)).toEqual([0, 0]);
    await act(async () => {
      options[1].click();
    });
    expect(onToggleOption).toHaveBeenCalledWith("grp_cheese", "opt_jalapenos");
  });
});
