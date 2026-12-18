/** @vitest-environment jsdom */
/**
 * W12-R6-F3: the offers screen must visibly say when the coupon authority
 * capped the list instead of presenting the first page as complete.
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

import { OffersTruncatedNotice } from "./offers";

let root: Root | null = null;
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  document.body.innerHTML = "";
});

describe("truncated offers list (W12-R6-F3)", () => {
  it("states that the capped list is partial, with the count that is shown", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(<OffersTruncatedNotice count={200} />));

    const status = host.querySelector('[role="status"]');
    expect(status?.textContent).toContain("Showing first 200 offers");
    expect(status?.textContent).toContain("aren't listed here");
  });

  it("the offers route renders the notice only when the store reports truncation", () => {
    const src = readFileSync(resolve(__dirname, "offers.tsx"), "utf8");
    expect(src).toContain("<OffersTruncatedNotice count={offers.length} />");
    expect(src).toMatch(/truncated &&/);
    expect(src).toContain("const truncated = useOffersStore((s) => s.truncated)");
  });
});
