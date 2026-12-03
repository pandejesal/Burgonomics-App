/** @vitest-environment jsdom */
/**
 * A11Y lane 2 (4) — route changes are silent and unfocused; no skip link.
 *
 * Client-side navigation unmounts the trigger, focus falls to body, and
 * nothing announces the new screen. The RouteA11y shell (rendered once in the
 * root, not per page) owns both halves: a skip link as the first focusable
 * element, and a route-change effect that moves focus to the new page's h1
 * (tabindex -1, preventScroll) or the main landmark when no h1 exists. These
 * tests fail against the pre-fix source (the component does not exist).
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const locationState = vi.hoisted(() => ({ pathname: "/cart" }));

vi.mock("@tanstack/react-router", () => ({
  useLocation: () => ({ pathname: locationState.pathname }),
}));

import { RouteA11y } from "./RouteA11y";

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
  locationState.pathname = "/cart";
  vi.clearAllMocks();
});

const FOCUSABLE =
  'a[href], button:not([disabled]), input, select, textarea, [tabindex]:not([tabindex="-1"])';

describe("RouteA11y skip link + route focus (a11y)", () => {
  it("renders the skip link as the first focusable element", async () => {
    await mount(
      <>
        <RouteA11y />
        <main id="main-content" tabIndex={-1}>
          <h1>Your Cart</h1>
        </main>
        <button type="button">Next</button>
      </>,
    );
    const focusable = Array.from(host!.querySelectorAll(FOCUSABLE));
    expect(focusable.length).toBeGreaterThan(1);
    const skip = focusable[0] as HTMLAnchorElement;
    expect(skip.tagName).toBe("A");
    expect(skip.getAttribute("href")).toBe("#main-content");
    expect(skip.textContent).toMatch(/skip to content/i);
  });

  it("does not steal focus on first mount", async () => {
    await mount(
      <>
        <RouteA11y />
        <main id="main-content" tabIndex={-1}>
          <h1>Your Cart</h1>
        </main>
      </>,
    );
    expect(document.activeElement).not.toBe(host!.querySelector("h1"));
  });

  it("moves focus to the new page heading on route change", async () => {
    await mount(
      <>
        <RouteA11y />
        <main id="main-content" tabIndex={-1}>
          <h1>Your Cart</h1>
        </main>
      </>,
    );
    locationState.pathname = "/checkout";
    await act(async () => {
      root!.render(
        <>
          <RouteA11y />
          <main id="main-content" tabIndex={-1}>
            <h1>Checkout</h1>
          </main>
        </>,
      );
    });
    const heading = host!.querySelector("h1") as HTMLElement;
    expect(heading.getAttribute("tabindex")).toBe("-1");
    expect(document.activeElement).toBe(heading);
  });

  it("falls back to the main landmark when the page has no h1", async () => {
    await mount(
      <>
        <RouteA11y />
        <main id="main-content" tabIndex={-1}>
          <h1>Your Cart</h1>
        </main>
      </>,
    );
    locationState.pathname = "/offers";
    await act(async () => {
      root!.render(
        <>
          <RouteA11y />
          <main id="main-content" tabIndex={-1}>
            <p>No heading on this screen</p>
          </main>
        </>,
      );
    });
    expect(document.activeElement).toBe(host!.querySelector("main"));
  });
});
