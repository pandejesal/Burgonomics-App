/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OTPInputGrid } from "./OTPInputGrid";

/**
 * Failed-verification accessibility: the boxes must expose the invalid
 * state to assistive tech (aria-invalid + aria-describedby pointing at the
 * on-screen error), and the transition into the error state must return
 * focus to the first box after the parent clears the failed code.
 */

describe("OTPInputGrid error accessibility", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  function boxes(): HTMLInputElement[] {
    return Array.from(container.querySelectorAll<HTMLInputElement>("input"));
  }

  it("marks every box invalid and described-by the error element when error is set", async () => {
    await act(async () =>
      root.render(
        <OTPInputGrid value="123456" onChange={vi.fn()} length={6} error errorId="otp-error" />,
      ),
    );
    for (const box of boxes()) {
      expect(box.getAttribute("aria-invalid")).toBe("true");
      expect(box.getAttribute("aria-describedby")).toBe("otp-error");
    }
  });

  it("omits invalid/described-by attributes in the healthy state", async () => {
    await act(async () =>
      root.render(<OTPInputGrid value="12" onChange={vi.fn()} length={6} errorId="otp-error" />),
    );
    for (const box of boxes()) {
      expect(box.getAttribute("aria-invalid")).toBeNull();
      expect(box.getAttribute("aria-describedby")).toBeNull();
    }
  });

  it("supports an explicit invalid prop without the legacy error flag", async () => {
    await act(async () =>
      root.render(
        <OTPInputGrid value="12" onChange={vi.fn()} length={6} invalid errorId="otp-error" />,
      ),
    );
    expect(boxes()[0].getAttribute("aria-invalid")).toBe("true");
    expect(boxes()[0].getAttribute("aria-describedby")).toBe("otp-error");
  });

  it("clears the boxes and focuses the first box when verification fails", async () => {
    const onChange = vi.fn();
    await act(async () =>
      root.render(<OTPInputGrid value="123456" onChange={onChange} length={6} autoFocus={false} />),
    );
    // Customer is sitting on the last box when the failure lands.
    await act(async () => boxes()[5].focus());
    expect(document.activeElement).toBe(boxes()[5]);

    // Parent clears the code and raises the error (auth.otp submit()).
    await act(async () =>
      root.render(
        <OTPInputGrid
          value=""
          onChange={onChange}
          length={6}
          autoFocus={false}
          error
          errorId="otp-error"
        />,
      ),
    );

    expect(boxes().map((b) => b.value)).toEqual(["", "", "", "", "", ""]);
    expect(document.activeElement).toBe(boxes()[0]);
  });
});
