/** @vitest-environment jsdom */
/**
 * A11Y lane 2 (cheap) — success confetti must respect prefers-reduced-motion.
 *
 * Pre-fix OrderSuccessCelebration always runs its canvas confetti burst
 * (and spring entrances), which vestibular-sensitive customers cannot opt out
 * of. These tests fail against the pre-fix source and pin:
 *  - with "reduce" preferred, no confetti animation frames are scheduled and
 *    the decorative canvas stays hidden from AT,
 *  - without the preference, the celebration still plays.
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("motion/react", () => {
  const passthrough = ({ children }: { children?: React.ReactNode }) => <>{children}</>;
  return {
    motion: new Proxy(
      {},
      { get: () => (props: { children?: React.ReactNode }) => <div>{props.children}</div> },
    ),
    AnimatePresence: passthrough,
    MotionConfig: passthrough,
  };
});

import { OrderSuccessCelebration } from "./OrderSuccessCelebration";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;
let host: HTMLDivElement | null = null;

const mount = async (ui: React.ReactElement) => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(ui));
};

const stubMatchMedia = (reduce: boolean) => {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: query.includes("reduce") ? reduce : false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
};

const stubCanvas2d = () => {
  const ctx = {
    clearRect: vi.fn(),
    save: vi.fn(),
    translate: vi.fn(),
    rotate: vi.fn(),
    fillRect: vi.fn(),
    restore: vi.fn(),
  };
  vi.spyOn(window.HTMLCanvasElement.prototype, "getContext").mockReturnValue(
    ctx as unknown as CanvasRenderingContext2D,
  );
  return ctx;
};

let rafSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  rafSpy = vi
    .spyOn(window, "requestAnimationFrame")
    .mockImplementation(() => 1 as unknown as number);
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  host = null;
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("OrderSuccessCelebration reduced motion (a11y)", () => {
  it("skips the confetti burst when reduced motion is preferred", async () => {
    stubMatchMedia(true);
    stubCanvas2d();
    await mount(<OrderSuccessCelebration orderNumber="A123" />);
    expect(rafSpy).not.toHaveBeenCalled();
    const canvas = host!.querySelector("canvas");
    expect(canvas).not.toBeNull();
    expect(canvas!.getAttribute("aria-hidden")).toBe("true");
    // The confirmation copy itself still renders.
    expect(host!.textContent).toContain("A123");
  });

  it("still celebrates when no motion preference is set", async () => {
    stubMatchMedia(false);
    stubCanvas2d();
    await mount(<OrderSuccessCelebration orderNumber="A123" />);
    expect(rafSpy).toHaveBeenCalled();
  });
});
