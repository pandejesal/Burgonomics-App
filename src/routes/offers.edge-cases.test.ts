/** @vitest-environment jsdom */
import { describe, expect, it } from "vitest";

import { buildOfferSections, isExpiredOffer, resolveActiveFilter } from "./offers";
import type { Offer } from "@/features/offers/models";

const offer = (overrides: Partial<Offer> = {}): Offer =>
  ({
    id: "o1",
    type: "combo",
    title: "Combo",
    description: "desc",
    automatic: false,
    discount: { mode: "flat", label: "10% off" },
    eligibility: {},
    status: "active",
    ...overrides,
  }) as Offer;

const T0 = Date.parse("2026-12-13T10:00:00.000Z");

describe("offers edge cases", () => {
  it("stale filter falls back to all so exactly one chip stays pressed", () => {
    const sections = buildOfferSections([offer()], T0);
    expect(resolveActiveFilter(sections, "combo")).toBe("combo");
    expect(resolveActiveFilter(sections, "delivery")).toBe("all");
    expect(resolveActiveFilter(sections, "all")).toBe("all");
    expect(resolveActiveFilter([], "combo")).toBe("all");
  });

  it("expiry is time-based: live at T0, gone once expiresAt passes", () => {
    const expiring = offer({ id: "x", expiresAt: "2026-12-13T10:05:00.000Z" });
    expect(isExpiredOffer(expiring, T0)).toBe(false);
    expect(buildOfferSections([expiring], T0)).toHaveLength(1);
    const after = Date.parse("2026-12-13T10:06:00.000Z");
    expect(isExpiredOffer(expiring, after)).toBe(true);
    // All-expired yields no sections (page then shows explicit empty state).
    expect(buildOfferSections([expiring], after)).toEqual([]);
    // Server-expired status also excluded; invalid date is not client-expired.
    expect(buildOfferSections([offer({ status: "expired" })], T0)).toEqual([]);
    expect(isExpiredOffer(offer({ expiresAt: "not-a-date" }), after)).toBe(false);
  });
});
