/** @vitest-environment jsdom */
/**
 * A11Y lane 2 (2) — money totals update silently (cart + checkout + payment).
 *
 * The payable figure changes on quantity/coupon/quote while only the quantity
 * itself is announced, so a blind customer hears "2" and never the new total.
 * All three screens render the shared PayableLiveTotal below: one polite,
 * atomic live region per screen pointed at the payable figure. These tests
 * fail against the pre-fix source (the component does not exist) and pin:
 *  - the figure lives inside a polite, atomic status region,
 *  - changing the value updates the announced text.
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import { PayableLiveTotal } from "./PayableLiveTotal";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  host = null;
  document.body.innerHTML = "";
});

const mount = async (ui: React.ReactElement) => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(ui));
};

describe("PayableLiveTotal (a11y)", () => {
  it("points a polite, atomic live region at the payable figure", async () => {
    await mount(<PayableLiveTotal label="To Pay" display="₹219" />);
    const region = host!.querySelector('[role="status"][aria-live="polite"]');
    expect(region).not.toBeNull();
    expect(region!.getAttribute("aria-atomic")).toBe("true");
    expect(region!.textContent).toContain("₹219");
  });

  it("announces the new total when quantity or coupon changes it", async () => {
    await mount(<PayableLiveTotal label="Estimated Total" display="₹349" />);
    await act(async () => {
      root!.render(<PayableLiveTotal label="Estimated Total" display="₹219" />);
    });
    const region = host!.querySelector('[role="status"][aria-live="polite"]');
    expect(host!.querySelectorAll('[role="status"]')).toHaveLength(1);
    expect(region!.textContent).toContain("₹219");
    expect(region!.textContent).not.toContain("₹349");
  });

  it("keeps an unknown bill honest instead of announcing a stale figure", async () => {
    await mount(<PayableLiveTotal label="To Pay" display="—" />);
    expect(host!.querySelector('[role="status"]')!.textContent).toContain("—");
  });
});
