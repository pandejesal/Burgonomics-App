/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppButton } from "./AppButton";
import { TextField } from "./TextField";

// React act() needs this flag outside of Jest.
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/core/services/haptics", () => ({
  HapticService: { impact: vi.fn().mockResolvedValue(undefined) },
}));
vi.mock("@/core/services/audio", () => ({
  AudioService: { playClick: vi.fn() },
}));
// Force the reduced-motion preference for every test in this file.
vi.mock("motion/react", () => ({
  motion: {},
  useReducedMotion: () => true,
}));

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  host = null;
  document.body.innerHTML = "";
});

async function mount(ui: React.ReactElement) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(ui));
  return host;
}

describe("AppButton — reduced motion (regression)", () => {
  it("does not spin the loader or scale on press when reduced motion is preferred", async () => {
    await mount(
      <AppButton loading size="sm">
        Pay ₹499
      </AppButton>,
    );
    const button = host!.querySelector("button") as HTMLButtonElement;

    // No spinning loader for reduced-motion users (status text still announces).
    expect(button.querySelector("svg.animate-spin")).toBeNull();
    expect(button.querySelector("svg")).not.toBeNull();
    // No press-scale / animated transition classes at all.
    expect(button.className).not.toMatch(/active:scale-/);
    expect(button.className).not.toMatch(/transition-all/);
    // Loading accessible name is still preserved under reduced motion.
    expect(button.getAttribute("aria-label")).toBe("Pay ₹499");
    expect(button.getAttribute("aria-busy")).toBe("true");
  });
});

describe("TextField — form error announcement (regression)", () => {
  it("merges a caller aria-describedby with the error id instead of dropping either", async () => {
    await mount(
      <>
        <p id="external-hint">Use the number on your order.</p>
        <TextField
          label="Phone"
          error="Enter a valid phone number"
          aria-describedby="external-hint"
        />
      </>,
    );
    const input = host!.querySelector("input") as HTMLInputElement;
    const describedBy = (input.getAttribute("aria-describedby") ?? "").split(/\s+/);

    expect(describedBy).toContain("external-hint");
    const errorId = describedBy.find((token) => token.endsWith("-helper"));
    expect(errorId).toBeTruthy();
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(document.getElementById(errorId!)?.textContent).toBe("Enter a valid phone number");
  });

  it("announces the error via role=alert, and stays silent for helper-only text", async () => {
    await mount(<TextField label="Phone" error="Enter a valid phone number" />);
    const input = host!.querySelector("input") as HTMLInputElement;
    const errorNode = document.getElementById(
      (input.getAttribute("aria-describedby") ?? "").split(/\s+/).pop() as string,
    );
    expect(errorNode?.getAttribute("role")).toBe("alert");
  });

  it("has no alert role and no aria-invalid when only helper text is present", async () => {
    await mount(<TextField label="Phone" helper="We may call about this order" />);
    const input = host!.querySelector("input") as HTMLInputElement;
    const helperId = (input.getAttribute("aria-describedby") ?? "").split(/\s+/).pop();
    expect(helperId).toBeTruthy();
    expect(document.getElementById(helperId!)?.getAttribute("role")).toBeNull();
    expect(input.getAttribute("aria-invalid")).toBeNull();
  });
});
