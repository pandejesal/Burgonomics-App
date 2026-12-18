/** @vitest-environment jsdom */
/**
 * W8-R1-F7 — the only live coverage of `CouponCard`.
 *
 * The card's Apply button must follow the server's verdict: a refused quote
 * explains itself and never calls `onApply`; a valid quote (or an applied
 * promo) drives the action. The old suite that covered this was `describe.skip`
 * against a removed client-side discount engine.
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/core/services/haptics", () => ({
  HapticService: { impact: vi.fn(), selection: vi.fn(), notification: vi.fn() },
}));

import { CouponCard } from "./CouponCard";
import { toast } from "sonner";
import type { Offer } from "../models";

const offer: Offer = {
  id: "offer_save100",
  type: "coupon",
  title: "Flat ₹100 off",
  description: "₹100 off on orders above ₹399",
  code: "SAVE100",
  automatic: false,
  discount: { mode: "flat", value: 100, label: "₹100 OFF" },
  eligibility: { minOrderValue: 399 },
  status: "active",
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.mocked(toast.error).mockClear();
  vi.mocked(toast.success).mockClear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

async function mount(props: Partial<React.ComponentProps<typeof CouponCard>> = {}) {
  await act(async () => root.render(<CouponCard offer={offer} {...props} />));
  return container;
}

function applyButton(host: HTMLElement): HTMLButtonElement {
  const button = [...host.querySelectorAll("button")].find(
    (candidate) => candidate.textContent?.trim() === "Apply",
  );
  expect(button, "Apply button").toBeTruthy();
  return button as HTMLButtonElement;
}

describe("CouponCard follows the server quote", () => {
  it("explains a refused quote and never calls onApply", async () => {
    const onApply = vi.fn();
    const host = await mount({
      quote: { valid: false, message: "Minimum order ₹399 to use this coupon." },
      onApply,
    });

    expect(host.textContent).toContain("Minimum order ₹399 to use this coupon.");

    await act(async () => applyButton(host).click());

    expect(onApply).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith("Minimum order ₹399 to use this coupon.");
  });

  it("applies when the server quote is valid", async () => {
    const onApply = vi.fn();
    const host = await mount({ quote: { valid: true, discount: 100 }, onApply });

    expect(host.textContent).not.toContain("Minimum order ₹399 to use this coupon.");

    await act(async () => applyButton(host).click());

    expect(onApply).toHaveBeenCalledWith(offer);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("removes an applied promo instead of applying it again", async () => {
    const onApply = vi.fn();
    const onRemove = vi.fn();
    const host = await mount({ applied: true, onApply, onRemove });

    const button = [...host.querySelectorAll("button")].find(
      (candidate) => candidate.textContent?.trim() === "Applied",
    ) as HTMLButtonElement;
    expect(button).toBeTruthy();

    await act(async () => button.click());

    expect(onRemove).toHaveBeenCalledWith(offer);
    expect(onApply).not.toHaveBeenCalled();
  });

  it("uses the offer status when no quote exists", async () => {
    const onApply = vi.fn();
    const host = await mount({ offer: { ...offer, status: "expired" }, onApply });

    expect(host.textContent).toContain("This offer has expired.");

    await act(async () => applyButton(host).click());

    expect(onApply).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith("This offer has expired.");
  });
});
