/**
 * Customer login — the +91 country-code badge must carry its label as text.
 *
 * Regression: the badge shipped as `<div aria-label="Country code">`. A generic
 * div has no role for a name to attach to, so assistive technology drops the
 * name and the visitor hears "plus ninety-one" out of context. axe reported it
 * as an `incomplete` node rather than a violation, which is exactly why it needs
 * a test: the gate could never fail on it.
 *
 * The fix leaves the badge's box and class list untouched and puts the label in
 * visually hidden text ahead of the code, so the field group is announced as
 * "Country code, +91" and the painted layout is identical.
 *
 * ReCAPTCHA is stubbed: this pins the rendered login field tree only, and the
 * invisible verifier host would otherwise need a real Firebase SDK.
 *
 * @vitest-environment jsdom
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@tanstack/react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-router")>();
  return {
    ...actual,
    Link: ({
      to,
      children,
      ...props
    }: React.PropsWithChildren<React.AnchorHTMLAttributes<HTMLAnchorElement> & { to: string }>) => (
      <a href={String(to)} {...props}>
        {children}
      </a>
    ),
  };
});

vi.mock("../src/features/auth/components/RecaptchaHost", () => ({
  RecaptchaHost: () => null,
}));

import { PhoneLoginForm } from "../src/features/auth/components/PhoneLoginForm";

/** The badge's class list, pinned so a markup fix cannot quietly restyle it. */
const BADGE_CLASSES = [
  "flex",
  "min-h-[56px]",
  "shrink-0",
  "items-center",
  "justify-center",
  "rounded-[var(--radius-medium)]",
  "border-[1.5px]",
  "border-divider",
  "bg-surface",
  "px-3.5",
  "type-body-large",
  "font-medium",
  "text-text-primary",
  "shadow-low",
];

describe("login country-code badge — labelled by real text, not aria-label on a div", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    vi.clearAllMocks();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root.render(<PhoneLoginForm onSubmit={vi.fn(async () => undefined)} />);
      await Promise.resolve();
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  function form(): HTMLFormElement {
    const element = container.querySelector<HTMLFormElement>("form");
    expect(element, "login form must render").not.toBeNull();
    return element!;
  }

  function countryLabel(): HTMLElement {
    const labels = Array.from(container.querySelectorAll<HTMLElement>("span.sr-only")).filter(
      (span) => span.textContent?.trim() === "Country code",
    );
    expect(labels, 'exactly one sr-only "Country code" label').toHaveLength(1);
    return labels[0];
  }

  it("has no aria-label on a generic div anywhere in the form", () => {
    const labelledDivs = Array.from(form().querySelectorAll<HTMLElement>("div[aria-label]")).map(
      (div) => div.getAttribute("aria-label"),
    );
    expect(labelledDivs, "a div has no role, so these names are dropped").toEqual([]);
    expect(container.querySelector('[aria-label="Country code"]')).toBeNull();
  });

  it("announces the field group as 'Country code' then the painted +91", () => {
    const label = countryLabel();
    const badge = label.parentElement;
    expect(badge, "the label must live inside the badge").not.toBeNull();
    expect(badge!.tagName).toBe("DIV");
    expect(badge!.getAttribute("aria-label")).toBeNull();

    // Document order is what a screen reader follows: label first, code second.
    const code = Array.from(badge!.children).find((child) => child.textContent?.trim() === "+91");
    expect(code, "the visible +91 must still be rendered").toBeDefined();
    expect(
      label.compareDocumentPosition(code!) & Node.DOCUMENT_POSITION_FOLLOWING,
      "sr-only label must precede the +91 text",
    ).toBeTruthy();

    // Text is the accessible content: not hidden from AT, and the group reads
    // as one phrase ("Country code +91").
    expect(badge!.closest("[aria-hidden='true']")).toBeNull();
    expect(label.getAttribute("aria-hidden")).toBeNull();
    expect(badge!.textContent?.replace(/\s+/g, "")).toBe("Countrycode+91");
  });

  it("keeps the badge's rendered box and the input's own label unchanged", () => {
    const badge = countryLabel().parentElement!;
    expect(badge.className.split(/\s+/)).toEqual(BADGE_CLASSES);

    const input = container.querySelector<HTMLInputElement>(
      'input[aria-label="Mobile number, 10 digits"]',
    );
    expect(input, "phone input must keep its own label").not.toBeNull();
    expect(input!.type).toBe("tel");
  });
});
