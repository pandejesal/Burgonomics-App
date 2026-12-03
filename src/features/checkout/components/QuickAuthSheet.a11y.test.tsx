/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { QuickAuthSheet } from "./QuickAuthSheet";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/features/auth/state/authStore", () => ({
  useAuthStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({ requestOtp: vi.fn(), verifyOtp: vi.fn() }),
}));
vi.mock("@/features/auth/components/RecaptchaHost", () => ({ RecaptchaHost: () => null }));
vi.mock("@/core/services/haptics", () => ({
  HapticService: { impact: vi.fn(), selection: vi.fn(), notification: vi.fn() },
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

// Motion's spring/exit work is irrelevant here and jsdom cannot run it; the
// DOM shape and the dialog contract are what this file exercises.
vi.mock("motion/react", async () => {
  const { createElement, forwardRef, Fragment } = await import("react");
  const MOTION_ONLY = new Set([
    "initial",
    "animate",
    "exit",
    "transition",
    "variants",
    "whileHover",
    "whileTap",
    "whileFocus",
    "layout",
  ]);
  const MotionDiv = forwardRef<HTMLDivElement, Record<string, unknown>>((props, ref) => {
    const domProps = Object.fromEntries(
      Object.entries(props).filter(([key]) => !MOTION_ONLY.has(key)),
    );
    return createElement("div", { ...domProps, ref });
  });
  MotionDiv.displayName = "MotionDiv";
  return {
    motion: { div: MotionDiv },
    AnimatePresence: ({ children }: { children?: React.ReactNode }) =>
      createElement(Fragment, null, children),
  };
});

function Harness({ onClose }: { onClose: () => void }) {
  const [open, setOpen] = React.useState(false);
  return (
    <div>
      <button
        id="pay-now"
        type="button"
        onClick={() => {
          setOpen(true);
        }}
      >
        Pay now
      </button>
      {/* Stands in for the app-shell pay bar portalled elsewhere on the page. */}
      <button id="page-control" type="button">
        Page control
      </button>
      <QuickAuthSheet
        isOpen={open}
        onClose={() => {
          setOpen(false);
          onClose();
        }}
        onSuccess={() => {}}
      />
    </div>
  );
}

async function mount(ui: React.ReactElement) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(ui));
  return {
    cleanup: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

function panel(): HTMLElement {
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
  if (!dialog) throw new Error("dialog panel is not mounted");
  return dialog;
}

function tabStops(): HTMLElement[] {
  return Array.from(
    panel().querySelectorAll<HTMLElement>("button:not([disabled]), input:not([disabled])"),
  );
}

function press(key: "Tab" | "Escape", init: KeyboardEventInit = {}) {
  const target = document.activeElement ?? document.body;
  target.dispatchEvent(
    new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }),
  );
}

async function openFrom(trigger: HTMLElement) {
  trigger.focus();
  await act(async () => trigger.click());
}

beforeEach(() => {
  document.body.style.overflow = "";
  document.documentElement.style.overflow = "";
});

afterEach(() => {
  vi.clearAllMocks();
});

it("opens as a labelled modal that takes focus inside itself and locks scroll", async () => {
  const onClose = vi.fn();
  const { cleanup } = await mount(<Harness onClose={onClose} />);
  const trigger = document.getElementById("pay-now") as HTMLButtonElement;

  await openFrom(trigger);

  const dialog = panel();
  expect(dialog.getAttribute("aria-modal")).toBe("true");
  const labelledBy = dialog.getAttribute("aria-labelledby");
  expect(labelledBy).toBeTruthy();
  expect(document.getElementById(labelledBy!)?.textContent).toContain("1-Tap Instant Login");
  // The phone field, not <body> or the page behind the sheet.
  expect(document.activeElement).toBe(document.getElementById("checkout-phone"));
  expect(dialog.contains(document.activeElement)).toBe(true);
  expect(document.body.style.overflow).toBe("hidden");

  await cleanup();
});

it("keeps Tab and Shift+Tab inside the sheet for 18 presses", async () => {
  const { cleanup } = await mount(<Harness onClose={vi.fn()} />);
  await openFrom(document.getElementById("pay-now") as HTMLButtonElement);

  const stops = tabStops();
  expect(stops.length).toBeGreaterThanOrEqual(2);

  stops[0].focus();
  for (let pressCount = 1; pressCount <= 18; pressCount += 1) {
    const expected = stops[pressCount % stops.length];
    await act(async () => press("Tab"));
    expect(document.activeElement, `Tab press ${pressCount}`).toBe(expected);
    expect(panel().contains(document.activeElement), `stays inside on press ${pressCount}`).toBe(
      true,
    );
  }

  // Backwards out of the first stop wraps to the last, never to page controls.
  stops[0].focus();
  await act(async () => press("Tab", { shiftKey: true }));
  expect(document.activeElement).toBe(stops[stops.length - 1]);

  await cleanup();
});

it("closes on Escape and restores focus to the control that opened it", async () => {
  const onClose = vi.fn();
  const { cleanup } = await mount(<Harness onClose={onClose} />);
  const trigger = document.getElementById("pay-now") as HTMLButtonElement;

  await openFrom(trigger);
  expect(panel().contains(document.activeElement)).toBe(true);

  await act(async () => press("Escape"));

  expect(onClose).toHaveBeenCalledTimes(1);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(document.activeElement).toBe(trigger);
  expect(document.body.style.overflow).toBe("");

  await cleanup();
});
