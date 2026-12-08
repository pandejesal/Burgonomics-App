/** @vitest-environment jsdom */
/**
 * A11Y regression: a generic div with aria-label is an axe
 * `aria-prohibited-attr` violation. OffersSkeleton must keep aria-busy on the
 * wrapper and announce the loading state from a separate hidden live region.
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import { OffersSkeleton } from "./offers";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;
let host: HTMLDivElement | null = null;

const mount = async () => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<OffersSkeleton />));
};

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  host = null;
  document.body.innerHTML = "";
});

describe("OffersSkeleton loading announcement (a11y)", () => {
  it("marks the wrapper busy without a prohibited aria-label", async () => {
    await mount();
    const wrapper = host!.firstElementChild as HTMLElement;
    expect(wrapper.getAttribute("aria-busy")).toBe("true");
    expect(wrapper.hasAttribute("aria-label")).toBe(false);
    expect(wrapper.querySelectorAll("div[aria-label], span[aria-label]")).toHaveLength(0);
  });

  it("announces the exact loading text in an unsuppressed sr-only status region", async () => {
    await mount();
    const wrapper = host!.firstElementChild as HTMLElement;
    const statuses = Array.from(wrapper.querySelectorAll('[role="status"]')) as HTMLElement[];
    expect(statuses).toHaveLength(1);

    const status = statuses[0];
    expect(status.textContent).toBe("Loading offers");
    expect(status.className.split(/\s+/)).toContain("sr-only");
    expect(status.getAttribute("aria-live")).toBe("polite");
    expect(status.getAttribute("aria-atomic")).toBe("true");
    // aria-busy on a status region suppresses the announcement.
    expect(status.hasAttribute("aria-busy")).toBe(false);
  });
});
