// @vitest-environment jsdom
/**
 * Lane 4 (keyboard semantics) — PaymentMethodList radiogroup.
 *
 * Pre-fix every payment option is a Tab stop and Arrow keys do nothing.
 * Fixed: a single tab stop with APG arrow navigation over the existing
 * `value`/`onChange` model. A blocked (aria-disabled) online option is
 * skipped by arrows; it keeps its tab stop only while it is the selected
 * option, with its reason and click guard unchanged.
 *
 * Real component, real stores. Only sonner is doubled (same as the
 * observed-offline contract test).
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const toastWarning = vi.hoisted(() => vi.fn());
const toastError = vi.hoisted(() => vi.fn());
vi.mock("sonner", () => ({
  toast: {
    warning: toastWarning,
    error: toastError,
    success: vi.fn(),
    info: vi.fn(),
  },
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

async function load() {
  vi.resetModules();
  const { useAppConfig } = await import("@/core/state/appConfigStore");
  const { PaymentMethodList } = await import("./PaymentMethodList");
  return { useAppConfig, PaymentMethodList };
}

type ListProps = React.ComponentProps<typeof import("./PaymentMethodList").PaymentMethodList>;
type ListMethod = ListProps["value"];

const healthyCash = { allowed: true, reason: null } satisfies ListProps["cashEligibility"];

let root: Root | null = null;
let host: HTMLDivElement | null = null;

async function mountList(
  Component: React.ComponentType<ListProps>,
  initial: ListMethod,
  online: boolean,
) {
  const { useAppConfig } = await import("@/core/state/appConfigStore");
  // A confirmed plugin answer: online (or observed offline) with no
  // "checking connection" ambiguity.
  useAppConfig.getState().setOnline(online);
  const changes: ListMethod[] = [];
  function Harness() {
    const [method, setMethod] = React.useState<ListMethod>(initial);
    return (
      <Component
        value={method}
        onChange={(next) => {
          changes.push(next);
          setMethod(next);
        }}
        cashEligibility={healthyCash}
      />
    );
  }
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<Harness />);
  });
  await act(async () => {});
  return { changes };
}

const onlineButton = () => document.querySelector<HTMLButtonElement>("#payment-option-online");
const cashButton = () => document.querySelector<HTMLButtonElement>("#payment-option-cash");
const radios = () =>
  Array.from(document.querySelectorAll<HTMLButtonElement>('button[role="radio"]'));

async function pressFocused(key: string) {
  const target = document.activeElement;
  if (!target) throw new Error("nothing is focused");
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
  await act(async () => {});
}

beforeAll(async () => {
  await import("./PaymentMethodList");
  await import("@/core/state/appConfigStore");
});

beforeEach(() => {
  toastWarning.mockClear();
  toastError.mockClear();
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: (query: string) => ({
      matches: query.includes("prefers-reduced-motion"),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  });
});

afterEach(async () => {
  const mountedRoot = root;
  if (mountedRoot) await act(async () => mountedRoot.unmount());
  root = null;
  host = null;
  document.body.innerHTML = "";
});

describe("PaymentMethodList roving radiogroup (online)", () => {
  it("exposes exactly one tab stop at the selected method and changes nothing on mount", async () => {
    const { PaymentMethodList } = await load();
    const { changes } = await mountList(PaymentMethodList, "online", true);
    expect(radios().length).toBe(2);
    expect(radios().map((radio) => radio.tabIndex)).toEqual([0, -1]);
    expect(changes).toEqual([]);
  });

  it("ArrowDown selects cash and moves focus; ArrowUp wraps back to online", async () => {
    const { PaymentMethodList } = await load();
    const { changes } = await mountList(PaymentMethodList, "online", true);
    onlineButton()!.focus();
    await pressFocused("ArrowDown");
    expect(changes).toEqual(["cash"]);
    expect(document.activeElement).toBe(cashButton());
    expect(cashButton()!.getAttribute("aria-checked")).toBe("true");
    await pressFocused("ArrowUp");
    expect(changes).toEqual(["cash", "online"]);
    expect(document.activeElement).toBe(onlineButton());
  });

  it("Home/End jump to the first/last options", async () => {
    const { PaymentMethodList } = await load();
    await mountList(PaymentMethodList, "cash", true);
    expect(radios().map((radio) => radio.tabIndex)).toEqual([-1, 0]);
    cashButton()!.focus();
    await pressFocused("Home");
    expect(document.activeElement).toBe(onlineButton());
    expect(onlineButton()!.getAttribute("aria-checked")).toBe("true");
    await pressFocused("End");
    expect(document.activeElement).toBe(cashButton());
    expect(cashButton()!.getAttribute("aria-checked")).toBe("true");
  });

  it("click still selects the clicked option", async () => {
    const { PaymentMethodList } = await load();
    const { changes } = await mountList(PaymentMethodList, "online", true);
    await act(async () => {
      cashButton()!.click();
    });
    expect(changes).toEqual(["cash"]);
  });
});

describe("PaymentMethodList blocked reason at group level (observed offline)", () => {
  it("exposes the blocked online reason in the radiogroup's accessible description", async () => {
    const { PaymentMethodList } = await load();
    await mountList(PaymentMethodList, "cash", false);
    const group = document.querySelector('[role="radiogroup"]');
    expect(group).not.toBeNull();
    const describedBy = group!.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    const description = (describedBy ?? "")
      .split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent ?? "")
      .join(" ");
    expect(description).toContain("Requires internet connection");

    // The option itself is unchanged: still rendered, still blocked, still guarded.
    const online = onlineButton()!;
    expect(online.getAttribute("aria-disabled")).toBe("true");
    expect(document.getElementById("payment-option-online-reason")?.textContent).toContain(
      "Requires internet connection",
    );
  });

  it("carries no group description when nothing is blocked", async () => {
    const { PaymentMethodList } = await load();
    await mountList(PaymentMethodList, "online", true);
    expect(
      document.querySelector('[role="radiogroup"]')!.getAttribute("aria-describedby"),
    ).toBeNull();
  });
});

describe("PaymentMethodList roving radiogroup (observed offline)", () => {
  it("keeps the blocked-but-selected online option as the single tab stop and skips it with arrows", async () => {
    const { PaymentMethodList } = await load();
    // Observed offline with cash offered: online is blocked (aria-disabled)
    // yet selected, so it keeps the tab stop; cash is enabled.
    const { changes } = await mountList(PaymentMethodList, "cash", false);
    const online = onlineButton()!;
    const cash = cashButton()!;
    expect(online.getAttribute("aria-disabled")).toBe("true");
    expect(online.tabIndex).toBe(-1);
    expect(cash.tabIndex).toBe(0);

    // The one enabled option is the only tab stop; arrows never select online.
    cash.focus();
    await pressFocused("ArrowDown");
    expect(document.activeElement).toBe(cash);
    expect(online.getAttribute("aria-checked")).toBe("false");
    expect(changes.every((change) => change === "cash")).toBe(true);
  });
});
