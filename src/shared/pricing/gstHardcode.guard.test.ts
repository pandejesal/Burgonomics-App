import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

/**
 * W7-R1-F3: one source for the GST rate and its labels.
 *
 * `shared/pricing/pricingEngine.ts` owns the numeric rate (`GST_RATE` =
 * CGST + SGST) and `shared/pricing/gstDisclosure.ts` derives every customer-
 * facing label from it. Every bill, receipt, invoice and checkout summary must
 * import those — a hand-typed "GST (5%)", "2.5% CGST" or a bare `gstRate: 0.05`
 * fallback drifts the moment the rate changes and silently misstates tax.
 *
 * RED against the pre-fix source, which hardcoded the label in six screens and
 * the 0.05 fallback in `features/payments/utils/resumeContext.ts`.
 */
const SRC_ROOT = resolve(__dirname, "..", "..");

/** The two legal homes of the literal rate/label. */
const ALLOWED = new Set(["shared/pricing/pricingEngine.ts", "shared/pricing/gstDisclosure.ts"]);

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      out.push(...walk(full));
      continue;
    }
    // Tests may assert the rendered string; only production source is guarded.
    if (!/\.(ts|tsx)$/.test(entry)) continue;
    if (/\.(test|spec)\.(ts|tsx)$/.test(entry)) continue;
    out.push(full);
  }
  return out;
}

const productionFiles = walk(SRC_ROOT)
  .map((file) => ({ file, rel: relative(SRC_ROOT, file).replace(/\\/g, "/") }))
  .filter(({ rel }) => !ALLOWED.has(rel));

/** A customer-facing label typed as a literal instead of imported. */
const LABEL_HARDCODE = /GST\s*\(5%\)/;
/** A CGST/SGST split typed as a literal instead of imported. */
const SPLIT_HARDCODE = /2\.5%\s*(?:CGST|SGST)/;
/**
 * A `0.05` that IS the GST rate (not an audio envelope or animation timing):
 * only flagged when a GST token sits beside it on the same line. Case-sensitive
 * on purpose — `sgst`/`cgst` are halves of `taxes`, not a mention of the rate.
 */
const RATE_HARDCODE = /(?:gstRate|\bGST_RATE\b|\bGST\b)[^\n]{0,32}\b0\.05\b/;
const RATE_HARDCODE_REVERSED = /\b0\.05\b[^\n]{0,32}(?:gstRate|\bGST_RATE\b|\bGST\b)/;

describe("GST labels and rates are single-sourced", () => {
  it("scans a non-vacuous set of production sources", () => {
    expect(productionFiles.length).toBeGreaterThan(100);
  });

  it("no production screen hardcodes the GST label or the CGST/SGST split", () => {
    const offenders = productionFiles.flatMap(({ file, rel }) => {
      const text = readFileSync(file, "utf8");
      const hits: string[] = [];
      if (LABEL_HARDCODE.test(text)) hits.push("GST (5%)");
      if (SPLIT_HARDCODE.test(text)) hits.push("2.5% CGST/SGST");
      return hits.map((hit) => `${rel}: ${hit}`);
    });
    expect(offenders).toEqual([]);
  });

  it("no production file falls back to a literal 0.05 GST rate", () => {
    const offenders = productionFiles
      .filter(({ file }) => {
        const text = readFileSync(file, "utf8");
        return RATE_HARDCODE.test(text) || RATE_HARDCODE_REVERSED.test(text);
      })
      .map(({ rel }) => rel);
    expect(offenders).toEqual([]);
  });

  it("the disclosure module derives the labels it exports from the engine rate", () => {
    const disclosure = readFileSync(resolve(__dirname, "gstDisclosure.ts"), "utf8");
    expect(disclosure).toContain("GST_RATE_PERCENT");
    expect(disclosure).toMatch(/GST_RATE_LABEL\s*=\s*`GST \(\$\{GST_RATE_PERCENT\}%\)`/);
    expect(disclosure).toMatch(/\$\{CGST_RATE_PERCENT\}% CGST \(\$\{cgstAmount\}\)/);
    expect(disclosure).toMatch(/\$\{SGST_RATE_PERCENT\}% SGST \(\$\{sgstAmount\}\)/);
  });
});
