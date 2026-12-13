/** @vitest-environment jsdom */
/**
 * `useRovingRadioGroup` — APG roving tabindex for custom radiogroups.
 *
 * A native radio group is one Tab stop with arrow-key navigation. These tests
 * pin that contract for the shared hook every custom radiogroup consumes:
 * exactly one tab stop, arrows move selection with focus, wrap-around,
 * Home/End, disabled options skipped, click untouched, no selection on mount.
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useRovingRadioGroup } from "./useRovingRadioGroup";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;
let host: HTMLDivElement | null = null;

const ALL = ["opt-a", "opt-b", "opt-c"];

function Harness({
  selected,
  disabledIds = [],
  onSelect,
}: {
  selected: string | null;
  disabledIds?: string[];
  onSelect: (id: string) => void;
}) {
  const { tabIndexFor, handleGroupKeyDown } = useRovingRadioGroup(
    ALL.map((id) => ({ id, disabled: disabledIds.includes(id) })),
    selected,
    onSelect,
  );
  return (
    <div role="radiogroup" aria-label="test group" onKeyDown={handleGroupKeyDown}>
      {ALL.map((id) => (
        <button
          key={id}
          type="button"
          role="radio"
          aria-checked={selected === id}
          aria-disabled={disabledIds.includes(id) || undefined}
          data-roving-value={id}
          tabIndex={tabIndexFor(id)}
          onClick={() => onSelect(id)}
        >
          {id}
        </button>
      ))}
    </div>
  );
}

async function mountControlled(initial: string | null, disabledIds: string[] = []) {
  const onSelect = vi.fn();
  function Controlled() {
    const [selected, setSelected] = React.useState<string | null>(initial);
    return (
      <Harness
        selected={selected}
        disabledIds={disabledIds}
        onSelect={(id) => {
          onSelect(id);
          setSelected(id);
        }}
      />
    );
  }
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<Controlled />);
  });
  await act(async () => {});
  return { onSelect };
}

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  host = null;
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

const radios = () => Array.from(host!.querySelectorAll<HTMLButtonElement>('button[role="radio"]'));

async function pressOnGroup(key: string) {
  const group = host!.querySelector('[role="radiogroup"]');
  if (!group) throw new Error("radiogroup not found");
  await act(async () => {
    group.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
  await act(async () => {});
}

async function pressFocused(key: string) {
  const target = document.activeElement;
  if (!target) throw new Error("nothing is focused");
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
  await act(async () => {});
}

describe("useRovingRadioGroup", () => {
  it("exposes exactly one tab stop at the selected option", async () => {
    const { onSelect } = await mountControlled("opt-b");
    expect(radios().map((radio) => radio.tabIndex)).toEqual([-1, 0, -1]);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("falls back to the first enabled option when nothing is selected", async () => {
    await mountControlled(null, ["opt-a"]);
    // opt-a is disabled so the single tab stop lands on opt-b.
    expect(radios().map((radio) => radio.tabIndex)).toEqual([-1, 0, -1]);
  });

  it("ArrowDown selects the next option and moves focus to it", async () => {
    const { onSelect } = await mountControlled("opt-a");
    radios()[0].focus();
    await pressFocused("ArrowDown");
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith("opt-b");
    expect(document.activeElement).toBe(radios()[1]);
    expect(radios()[1].getAttribute("aria-checked")).toBe("true");
  });

  it("ArrowUp wraps from the first option to the last", async () => {
    const { onSelect } = await mountControlled("opt-a");
    radios()[0].focus();
    await pressFocused("ArrowUp");
    expect(onSelect).toHaveBeenCalledWith("opt-c");
    expect(document.activeElement).toBe(radios()[2]);
  });

  it("ArrowDown wraps from the last option to the first", async () => {
    const { onSelect } = await mountControlled("opt-c");
    radios()[2].focus();
    await pressFocused("ArrowDown");
    expect(onSelect).toHaveBeenCalledWith("opt-a");
    expect(document.activeElement).toBe(radios()[0]);
  });

  it("Home and End jump to the first and last enabled options", async () => {
    const { onSelect } = await mountControlled("opt-b", ["opt-c"]);
    radios()[1].focus();
    await pressFocused("End");
    // opt-c is disabled: End lands on the last ENABLED option, opt-b itself.
    expect(onSelect).toHaveBeenCalledWith("opt-b");
    await pressFocused("Home");
    expect(onSelect).toHaveBeenLastCalledWith("opt-a");
    expect(document.activeElement).toBe(radios()[0]);
  });

  it("skips disabled options in both arrow directions", async () => {
    const { onSelect } = await mountControlled("opt-a", ["opt-b"]);
    radios()[0].focus();
    await pressFocused("ArrowDown");
    expect(onSelect).toHaveBeenCalledWith("opt-c");
    expect(document.activeElement).toBe(radios()[2]);
    await pressFocused("ArrowUp");
    expect(onSelect).toHaveBeenLastCalledWith("opt-a");
    expect(document.activeElement).toBe(radios()[0]);
  });

  it("does not put the single tab stop on a selected but disabled (aria-disabled) option", async () => {
    await mountControlled("opt-b", ["opt-b"]);
    // opt-b is selected yet disabled: Tab must land on the first enabled option.
    expect(radios().map((radio) => radio.tabIndex)).toEqual([0, -1, -1]);
  });

  it("ArrowLeft from outside the group wraps to the last enabled option, not the second-to-last", async () => {
    const { onSelect } = await mountControlled("opt-a");
    await pressOnGroup("ArrowLeft");
    expect(onSelect).toHaveBeenCalledWith("opt-c");
    expect(document.activeElement).toBe(radios()[2]);
  });

  it("ArrowLeft from outside the group skips a disabled last option", async () => {
    const { onSelect } = await mountControlled("opt-a", ["opt-c"]);
    await pressOnGroup("ArrowLeft");
    expect(onSelect).toHaveBeenCalledWith("opt-b");
    expect(document.activeElement).toBe(radios()[1]);
  });

  it("leaves click selection untouched", async () => {
    const { onSelect } = await mountControlled("opt-a");
    await act(async () => {
      radios()[2].click();
    });
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith("opt-c");
  });

  it("ignores non-navigation keys", async () => {
    const { onSelect } = await mountControlled("opt-a");
    radios()[0].focus();
    await pressFocused("Enter");
    expect(onSelect).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(radios()[0]);
  });
});
