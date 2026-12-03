/** @vitest-environment jsdom */
/**
 * A11Y lane 2 (cheap) — coupon input must expose its error to AT.
 *
 * Pre-fix the PromoInput error renders as role="alert" but the input carries
 * no aria-invalid / aria-describedby, so the association is lost when focus
 * stays in the field. These tests fail against the pre-fix source and pin:
 *  - aria-invalid="true" + aria-describedby pointing at the error while the
 *    error is shown, and a clean state otherwise.
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children?: React.ReactNode }) => <span>{children}</span>,
}));
vi.mock("@/features/cart/repositories/CartRepository", () => ({
  cartRepository: {
    applyPromo: vi.fn(async () => ({
      success: false,
      error: { code: "INVALID_CODE", message: "That code did not work." },
    })),
    removePromo: vi.fn(async () => ({ success: true, data: undefined })),
  },
}));

import { PromoInput } from "./PromoInput";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;
let host: HTMLDivElement | null = null;

const mount = async (ui: React.ReactElement) => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(ui));
};

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  host = null;
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

const setInputValue = async (input: HTMLInputElement, value: string) => {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      "value",
    )!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

describe("PromoInput coupon error association (a11y)", () => {
  it("starts valid with no error association", async () => {
    await mount(<PromoInput applied={null} onChanged={() => {}} />);
    const input = host!.querySelector("input") as HTMLInputElement;
    expect(input.getAttribute("aria-invalid")).toBe("false");
    expect(input.hasAttribute("aria-describedby")).toBe(false);
  });

  it("marks the input invalid and describes it by the shown error", async () => {
    await mount(<PromoInput applied={null} onChanged={() => {}} />);
    const input = host!.querySelector("input") as HTMLInputElement;
    await setInputValue(input, "BADCODE");
    const form = host!.querySelector("form") as HTMLFormElement;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    // applyPromo is async: flush the microtask queue inside act.
    await act(async () => {});
    const describedBy = input.getAttribute("aria-describedby");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(describedBy).toBeTruthy();
    const error = host!.querySelector(`#${CSS.escape(describedBy!)}`);
    expect(error).not.toBeNull();
    expect(error!.textContent).toContain("That code did not work.");
  });
});
