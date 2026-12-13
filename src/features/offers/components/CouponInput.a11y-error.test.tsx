/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

// AppButton (rendered by CouponInput) pulls in device audio/haptics — hermetic.
vi.mock("@/core/services/haptics", () => ({ HapticService: { impact: vi.fn() } }));
vi.mock("@/core/services/audio", () => ({ AudioService: { playClick: vi.fn() } }));

import { CouponInput } from "./CouponInput";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  host?.remove();
  host = null;
});

async function mount(error: string | null) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<CouponInput onSubmit={vi.fn().mockResolvedValue(undefined)} error={error} />);
  });
  return host.querySelector<HTMLInputElement>('input[aria-label="Coupon code"]')!;
}

describe("CouponInput error association", () => {
  it("ties the coupon error text to the input when an error is present", async () => {
    const input = await mount("That coupon code is not valid.");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    const describedBy = input.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    const errorEl = document.getElementById(describedBy!);
    expect(errorEl?.textContent).toContain("That coupon code is not valid.");
  });

  it("marks the input valid with no dangling described-by when there is no error", async () => {
    const input = await mount(null);
    expect(input.getAttribute("aria-invalid")).toBe("false");
    expect(input.getAttribute("aria-describedby")).toBeNull();
  });
});
