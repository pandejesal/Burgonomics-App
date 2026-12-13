/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  OffersFilteredEmpty,
  buildOfferSections,
  isExpiredOffer,
  selectVisibleSections,
} from "./offers";
import type { Offer } from "@/features/offers/models";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const NOW = Date.parse("2026-12-13T12:00:00Z");
const make = (over: Partial<Offer>): Offer =>
  ({
    id: "o1",
    type: "coupon",
    title: "Offer",
    description: "Desc",
    code: "SAVE10",
    automatic: false,
    discount: { mode: "flat", label: "10% off" },
    eligibility: {},
    status: "active",
    ...over,
  }) as Offer;

let root: Root | null = null;
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  document.body.innerHTML = "";
});

describe("expired offers are excluded from the list", () => {
  it("is expired by status or past expiresAt; future/invalid are not", () => {
    expect(isExpiredOffer(make({ status: "expired" }), NOW)).toBe(true);
    expect(isExpiredOffer(make({ expiresAt: "2026-12-13T11:59:59Z" }), NOW)).toBe(true);
    expect(isExpiredOffer(make({ expiresAt: "2026-12-13T12:00:00Z" }), NOW)).toBe(true);
    expect(isExpiredOffer(make({ expiresAt: "2026-12-14T00:00:00Z" }), NOW)).toBe(false);
    expect(isExpiredOffer(make({ expiresAt: "not-a-date" }), NOW)).toBe(false);
    expect(isExpiredOffer(make({}), NOW)).toBe(false);
  });

  it("buildOfferSections drops expired offers entirely", () => {
    const sections = buildOfferSections(
      [
        make({ id: "live", code: "LIVE" }),
        make({ id: "gone-status", code: "BURGERBOGO", status: "expired" }),
        make({ id: "gone-date", code: "OLD", expiresAt: "2026-01-01T00:00:00Z" }),
      ],
      NOW,
    );
    expect(sections.flatMap((s) => s.items.map((o) => o.id))).toEqual(["live"]);
  });
});

describe("stale filter shows an explicit empty state, not a blank list", () => {
  it("selectVisibleSections returns [] for a filter with no section", () => {
    const sections = buildOfferSections([make({ id: "a" })], NOW);
    expect(selectVisibleSections(sections, "combo")).toEqual([]);
    expect(selectVisibleSections(sections, "all")).toHaveLength(1);
  });

  it("OffersFilteredEmpty announces via role=status and Show all resets the filter", async () => {
    const onShowAll = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(<OffersFilteredEmpty onShowAll={onShowAll} />));
    const status = host.querySelector('[role="status"]');
    expect(status?.textContent).toContain("No offers to show right now.");
    const button = Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent === "Show all offers",
    );
    expect(button).toBeTruthy();
    await act(async () => button!.click());
    expect(onShowAll).toHaveBeenCalledTimes(1);
  });
});
