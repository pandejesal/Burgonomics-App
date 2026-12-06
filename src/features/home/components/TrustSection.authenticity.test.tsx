import { describe, expect, it } from "vitest";
import { TRUST_CLAIMS, TRUST_HEADER } from "./TrustSection";

/**
 * Copy guard for the Home trust strip. Every claim here must be checkable
 * against the menu, so certification, sourcing and "zero risk" wording is
 * banned outright — plus the general marketing vocabulary the owner is trying
 * to get out of the app.
 */
const BANNED =
  /elevate|ultimate|irresistible|savor|taste buds|flavor explosion|out-of-this-world|decadent|indulgent|one tap away|handcrafted/i;
const UNSUPPORTED =
  /certified|certification|farm[- ]?fresh|farm[- ]?sourced|artisanal|chef[- ]?crafted|mascot approved|zero cross[- ]?contamination|gourmet|premium/i;

const strings = [
  TRUST_HEADER.title,
  TRUST_HEADER.subtitle,
  ...TRUST_CLAIMS.flatMap((claim) => [claim.title, claim.description]),
];

describe("TrustSection copy", () => {
  it("stays inside the marketing and unsupported-claim vocabulary", () => {
    expect(strings.filter((text) => BANNED.test(text))).toEqual([]);
    expect(strings.filter((text) => UNSUPPORTED.test(text))).toEqual([]);
  });

  it("still states the 100% pure veg fact", () => {
    expect(strings.join(" ")).toMatch(/100% pure veg/i);
  });

  it("keeps three claims with a title and a description each", () => {
    expect(TRUST_CLAIMS).toHaveLength(3);
    for (const claim of TRUST_CLAIMS) {
      expect(claim.title.trim().length).toBeGreaterThan(0);
      expect(claim.description.trim().length).toBeGreaterThan(0);
    }
  });
});
