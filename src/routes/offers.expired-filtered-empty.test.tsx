/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  OffersFailureState,
  OffersFilteredEmpty,
  buildOfferSections,
  isExpiredOffer,
  selectVisibleSections,
} from "./offers";
import type { OffersFailure } from "@/features/offers/state/offersStore";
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

  it("the zero-offer route state renders the offers empty copy, not the menu placeholder", () => {
    // W6-R1-F2: `status === "empty"` used to render PetpoojaSyncPlaceholder
    // ("This outlet's menu isn't available yet") — a menu claim on a screen
    // where the menu is fine and there are simply no live offers.
    const src = readFileSync(resolve(__dirname, "offers.tsx"), "utf8");
    const start = src.indexOf('{status === "empty"');
    const end = src.indexOf("{/* Sections", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const emptyBranch = src.slice(start, end);
    expect(emptyBranch).toContain("OffersFilteredEmpty");
    expect(emptyBranch).not.toContain("PetpoojaSyncPlaceholder");
    expect(src).not.toContain("PetpoojaSyncPlaceholder");
  });
});

describe("offers failure actions follow the failure, not a blanket retry", () => {
  const failure = (over: Partial<OffersFailure>): OffersFailure => ({
    code: "OFFERS_UNAVAILABLE",
    message: "Could not load offers. Please try again.",
    retryable: true,
    requiresAuth: false,
    ...over,
  });

  const renderFailure = async (value: OffersFailure, onRetry?: () => void) => {
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(<OffersFailureState failure={value} onRetry={onRetry} />));
    return host;
  };

  it("AUTH_REQUIRED offers Sign in to /auth/login?redirect=/offers and never Try again", async () => {
    const onRetry = vi.fn();
    const host = await renderFailure(
      failure({
        code: "AUTH_REQUIRED",
        message: "Your session expired. Please sign in again to use offers.",
        retryable: false,
        requiresAuth: true,
      }),
      onRetry,
    );

    expect(host.textContent).toContain("Sign in to see offers");
    expect(host.textContent).toContain("Please sign in again");
    const signIn = host.querySelector<HTMLAnchorElement>('a[href*="/auth/login"]');
    expect(signIn, "an auth failure needs a sign-in action").not.toBeNull();
    expect(signIn!.getAttribute("href")).toContain("redirect=%2Foffers");
    expect(
      Array.from(host.querySelectorAll("button")).some((b) => b.textContent === "Try again"),
    ).toBe(false);
    expect(onRetry).not.toHaveBeenCalled();
  });

  it("a retryable outage renders Try again and calls the refresh", async () => {
    const onRetry = vi.fn();
    const host = await renderFailure(failure({ code: "OFFERS_UNAVAILABLE" }), onRetry);

    const button = Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent === "Try again",
    );
    expect(button).toBeTruthy();
    await act(async () => button!.click());
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("OFFLINE / NOT_CONFIGURED failures do not invite a retry", async () => {
    const onRetry = vi.fn();
    const offline = await renderFailure(
      failure({ code: "OFFLINE", message: "You're offline.", retryable: false }),
      onRetry,
    );
    expect(offline.textContent).toContain("You're offline.");
    expect(
      Array.from(offline.querySelectorAll("button")).some((b) => b.textContent === "Try again"),
    ).toBe(false);

    const notConfigured = await renderFailure(
      failure({
        code: "OFFERS_NOT_CONFIGURED",
        message: "Offers aren't available on this build.",
        retryable: false,
      }),
      onRetry,
    );
    expect(
      Array.from(notConfigured.querySelectorAll("button")).some(
        (b) => b.textContent === "Try again",
      ),
    ).toBe(false);
    expect(onRetry).not.toHaveBeenCalled();
  });
});
