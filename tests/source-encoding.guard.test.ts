/**
 * W8-R2-F7 — no cp1252 round-trip damage in the customer sources.
 *
 * Nine files carried mojibake (an em dash, box-drawing rules and arrows whose
 * UTF-8 bytes were once read as Windows-1252 and re-saved): comments and test
 * titles rendered as garbage, and one test compared against a mangled string.
 * The bytes are fixed; this guard keeps a future editor from reintroducing
 * them. The offending sequences are described with escapes below rather than
 * typed literally, so this file is not itself an offender.
 *
 * The scan is byte-shape based: a lead mojibake byte (U+00C2/U+00C3/U+00E2)
 * followed by another cp1252 punctuation character never appears in correct
 * English copy.
 */
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const ROOT = resolve(__dirname, "..");

/** e.g. "\u00e2\u20ac\u201d", "\u00c3\u00a9", "\u00c2 \u2026". */
const MOJIBAKE = new RegExp(
  "[\\u00c2\\u00c3\\u00e2]" +
    "[\\u0080-\\u009f\\u2013\\u2014\\u2018\\u2019\\u201a\\u201c\\u201d\\u201e" +
    "\\u2020\\u2021\\u2022\\u2026\\u2030\\u2039\\u203a\\u20ac\\u2122\\u0192\\u02c6\\u02dc]",
);

/**
 * `tests/legal-pages.test.ts` intentionally keeps a byte-level guard whose
 * regex contains those sequences: it checks the published HTML for them.
 */
const ALLOWED = new Set(["tests/legal-pages.test.ts"]);

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules") continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...walk(full));
      continue;
    }
    if (!/\.(ts|tsx)$/.test(entry)) continue;
    out.push(full);
  }
  return out;
}

const files = [...walk(join(ROOT, "src")), ...walk(join(ROOT, "tests"))].map((file) => ({
  file,
  rel: relative(ROOT, file).replace(/\\/g, "/"),
}));

describe("customer sources are clean UTF-8 (no cp1252 mojibake)", () => {
  it("scans a non-vacuous set of files", () => {
    expect(files.length).toBeGreaterThan(100);
  });

  it("has no cp1252-mangled dashes, accents or arrows", () => {
    const offenders = files
      .filter(({ rel }) => !ALLOWED.has(rel))
      .flatMap(({ file, rel }) => {
        const lines = readFileSync(file, "utf8").split("\n");
        return lines
          .map((line, index) => ({ line, number: index + 1 }))
          .filter(({ line }) => MOJIBAKE.test(line))
          .map(({ number }) => `${rel}:${number}`);
      });

    expect(offenders).toEqual([]);
  });
});
