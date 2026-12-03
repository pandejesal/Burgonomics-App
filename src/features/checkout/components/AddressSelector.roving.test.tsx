/** @vitest-environment jsdom */
/**
 * Lane 4 (keyboard semantics) — AddressSelector radiogroup.
 *
 * Pre-fix every address option is a Tab stop (`tabIndex={0}`) and Arrow keys
 * do nothing, while the group announces itself as a `radiogroup`. Fixed: a
 * single tab stop with APG arrow navigation that reuses the existing
 * `onSelectAddress` state model.
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/core/services/haptics", () => ({
  HapticService: { selection: vi.fn(), impact: vi.fn() },
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children?: React.ReactNode }) => <span>{children}</span>,
}));

import { AddressSelector } from "./AddressSelector";
import type { Address } from "@/features/addresses/models";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;
let host: HTMLDivElement | null = null;

const addresses = (["addr-1", "addr-2", "addr-3"] as const).map((id, index): Address => ({
  id,
  label: "home",
  customLabel: `Home ${index + 1}`,
  line1: `${index + 1} Test Street`,
  city: "Surat",
  pincode: "395007",
  isDefault: index === 0,
}));

const onSelectSpy = vi.fn();

function ControlledSpy({ initialId }: { initialId: string | null }) {
  const [selectedId, setSelectedId] = React.useState<string | null>(initialId);
  return (
    <AddressSelector
      addresses={addresses}
      selectedAddress={addresses.find((addr) => addr.id === selectedId) ?? null}
      activeStore={null}
      onSelectAddress={(addr) => {
        onSelectSpy(addr);
        setSelectedId(addr.id);
      }}
    />
  );
}

async function mount(initialId: string | null, Spy: typeof ControlledSpy = ControlledSpy) {
  onSelectSpy.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<Spy initialId={initialId} />);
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

describe("AddressSelector roving radiogroup", () => {
  it("exposes exactly one tab stop at the selected address and selects nothing on mount", async () => {
    await mount("addr-2");
    expect(radios().length).toBe(3);
    expect(radios().map((radio) => radio.tabIndex)).toEqual([-1, 0, -1]);
    expect(onSelectSpy).not.toHaveBeenCalled();
  });

  it("gives the first address the tab stop when nothing is selected", async () => {
    await mount(null);
    expect(radios().map((radio) => radio.tabIndex)).toEqual([0, -1, -1]);
  });

  it("ArrowDown selects the next address and moves focus to it", async () => {
    await mount("addr-1");
    radios()[0].focus();
    await pressFocused("ArrowDown");
    expect(onSelectSpy).toHaveBeenCalledTimes(1);
    expect(onSelectSpy.mock.calls[0]?.[0]).toMatchObject({ id: "addr-2" });
    expect(document.activeElement).toBe(radios()[1]);
    expect(radios()[1].getAttribute("aria-checked")).toBe("true");
  });

  it("ArrowUp wraps from the first address to the last", async () => {
    await mount("addr-1");
    radios()[0].focus();
    await pressFocused("ArrowUp");
    expect(onSelectSpy.mock.calls[0]?.[0]).toMatchObject({ id: "addr-3" });
    expect(document.activeElement).toBe(radios()[2]);
  });

  it("ArrowRight/ArrowLeft move forward and back, Home/End jump to the ends", async () => {
    await mount("addr-2");
    radios()[1].focus();
    await pressFocused("ArrowRight");
    expect(onSelectSpy).toHaveBeenLastCalledWith(expect.objectContaining({ id: "addr-3" }));
    await pressFocused("ArrowLeft");
    expect(onSelectSpy).toHaveBeenLastCalledWith(expect.objectContaining({ id: "addr-2" }));
    await pressFocused("End");
    expect(onSelectSpy).toHaveBeenLastCalledWith(expect.objectContaining({ id: "addr-3" }));
    expect(document.activeElement).toBe(radios()[2]);
    await pressFocused("Home");
    expect(onSelectSpy).toHaveBeenLastCalledWith(expect.objectContaining({ id: "addr-1" }));
    expect(document.activeElement).toBe(radios()[0]);
  });

  it("click still selects the clicked address", async () => {
    await mount("addr-1");
    await act(async () => {
      radios()[2].click();
    });
    expect(onSelectSpy).toHaveBeenCalledTimes(1);
    expect(onSelectSpy.mock.calls[0]?.[0]).toMatchObject({ id: "addr-3" });
    expect(radios()[2].getAttribute("aria-checked")).toBe("true");
  });

  it("keeps the group labelled and every option announced as a radio", async () => {
    await mount("addr-1");
    expect(host!.querySelector('[role="radiogroup"]')?.getAttribute("aria-label")).toBe(
      "Delivery addresses",
    );
    expect(radios().map((radio) => radio.getAttribute("aria-checked"))).toEqual([
      "true",
      "false",
      "false",
    ]);
  });
});
