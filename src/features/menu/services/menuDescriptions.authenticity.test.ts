import { describe, expect, it } from "vitest";
import { MENU_DESCRIPTIONS } from "./menuDescriptions";

/**
 * Copy guard for the static menu fallback descriptions.
 *
 * The owner does not want the app to read as AI/marketing copy, so this file
 * pins two properties of `MENU_DESCRIPTIONS`:
 *
 *   1. no puffery vocabulary ("elevate", "irresistible", "one tap away", ...);
 *   2. still a plain, bounded sentence per item — non-empty, no emoji, short
 *      enough to fit a card.
 *
 * It also spot-checks that the factual strings the owner's spreadsheet listed
 * (patty types, brand sauces, cheese stuffing) survived the copy pass. It is a
 * vocabulary guard, not a proof of factuality: new copy still needs a review.
 */
const BANNED =
  /elevate|ultimate|irresistible|savor|taste buds|flavor explosion|out-of-this-world|decadent|indulgent|one tap away|handcrafted/i;

/** Emoji / pictograph blocks — emoji as interface copy is out. */
const EMOJI = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/u;

const MAX_CHARS = 220;
const MAX_WORDS = 26;

const entries = Object.entries(MENU_DESCRIPTIONS);

describe("MENU_DESCRIPTIONS authenticity", () => {
  it("has entries to check", () => {
    expect(entries.length).toBeGreaterThan(40);
  });

  it("carries no marketing puffery", () => {
    const offenders = entries.filter(([, text]) => BANNED.test(text)).map(([name]) => name);
    expect(offenders).toEqual([]);
  });

  it("keeps every line a plain, non-empty sentence under the card budget", () => {
    const problems = entries.flatMap(([name, text]) => {
      const issues: string[] = [];
      if (text.trim().length === 0) issues.push(`${name}: empty`);
      if (text.length > MAX_CHARS) issues.push(`${name}: ${text.length} chars`);
      if (text.trim().split(/\s+/).length > MAX_WORDS) issues.push(`${name}: too many words`);
      if (EMOJI.test(text)) issues.push(`${name}: emoji`);
      if (!/[a-z]/i.test(text)) issues.push(`${name}: no words`);
      return issues;
    });
    expect(problems).toEqual([]);
  });

  it("keeps the owner's factual strings from the source spreadsheet", () => {
    expect(MENU_DESCRIPTIONS["hero burger"]).toContain("Aloo Patty");
    expect(MENU_DESCRIPTIONS["tandoori paneer burger"]).toContain("mozzarella");
    expect(MENU_DESCRIPTIONS["gochuchang burger"]).toContain("Gochujang");
    expect(MENU_DESCRIPTIONS["great indian burger"]).toContain("kadhai gravy");
    expect(MENU_DESCRIPTIONS["cheese jalapeno burger"]).toContain("ghost pepper");
    expect(MENU_DESCRIPTIONS["american burger"]).toContain("black olives");
  });
});
