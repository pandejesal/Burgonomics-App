"use strict";
/**
 * Encoding guard for the executable scripts (W8-R2-F7, 2026-12-18).
 *
 * A mis-decoded UTF-8 em dash / ellipsis / accented letter does not break a
 * script, so it survives review: `scripts/validate-ios-workflow.test.cjs`
 * carried 25 lines of a cp1252-round-tripped em dash (U+00E2 U+20AC U+201D)
 * instead of U+2014, plus one ellipsis, one left-right arrow and one en dash.
 * The text renders as garbage in editors, CI logs and reviewer diffs, and a
 * search for the real character silently misses it.
 *
 * The needles below are built from code points, never written literally, so
 * this file cannot fail its own scan.
 *
 * Run: node --test scripts/encoding.test.cjs
 */
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const SCRIPTS = __dirname;

const MOJIBAKE = [
  {
    label: "double-encoded dash/ellipsis (U+00E2 U+20AC prefix)",
    needle: String.fromCharCode(0xe2, 0x20ac),
  },
  {
    label: "double-encoded accented letter (U+00C3 U+00A9)",
    needle: String.fromCharCode(0xc3, 0xa9),
  },
  {
    label: "double-encoded no-break space (U+00C2 U+00A0)",
    needle: String.fromCharCode(0xc2, 0xa0),
  },
  {
    label: "lossy U+FFFD replacement character",
    needle: String.fromCharCode(0xfffd),
  },
];

const BOM = String.fromCharCode(0xfeff);

/** Offending `file:line` entries for one file's text. */
function mojibakeFindings(relative, text) {
  const findings = [];
  text.split(/\r?\n/).forEach((line, index) => {
    for (const { label, needle } of MOJIBAKE) {
      if (line.includes(needle)) findings.push(`${relative}:${index + 1}: ${label}`);
    }
  });
  if (text.startsWith(BOM)) findings.push(`${relative}:1: UTF-8 BOM`);
  return findings;
}

test("scripts carry no mojibake or BOM", () => {
  const files = fs
    .readdirSync(SCRIPTS)
    .filter((name) => /\.(?:cjs|mjs)$/.test(name))
    .sort();
  assert.ok(files.length >= 20, `only ${files.length} script files scanned — the guard is vacuous`);

  const findings = files.flatMap((name) =>
    mojibakeFindings(`scripts/${name}`, fs.readFileSync(path.join(SCRIPTS, name), "utf8")),
  );
  assert.deepStrictEqual(
    findings,
    [],
    "scripts must be UTF-8 with real dashes/ellipses, not cp1252 mojibake:\n" + findings.join("\n"),
  );
});

test("operator docs carry no mojibake or BOM", () => {
  const files = [
    "README.md",
    "AGENTS.md",
    "NATIVE-RELEASE.md",
    "MAC_INSTRUCTIONS.txt",
    ".env.example",
    ...fs
      .readdirSync(path.join(ROOT, "docs"))
      .filter((name) => /\.md$/.test(name))
      .map((name) => `docs/${name}`),
  ];
  assert.ok(files.length >= 5, `only ${files.length} docs scanned — the guard is vacuous`);

  const findings = files.flatMap((relative) =>
    mojibakeFindings(relative, fs.readFileSync(path.join(ROOT, relative), "utf8")),
  );
  assert.deepStrictEqual(
    findings,
    [],
    "docs must be UTF-8 with real dashes/ellipses, not cp1252 mojibake:\n" + findings.join("\n"),
  );
});

test("the detector is not vacuous: a mojibake sample is caught, clean text is not", () => {
  const emDashMojibake = String.fromCharCode(0xe2, 0x20ac, 0x201d); // cp1252 em dash
  const eAcuteMojibake = String.fromCharCode(0xc3, 0xa9); // cp1252 e-acute
  const sample = `// caf${eAcuteMojibake} ${emDashMojibake} guard`;
  const found = mojibakeFindings("fixture.cjs", sample);
  assert.ok(found.length >= 2, `the sample must be flagged, saw ${found.length}`);

  // Real UTF-8 text, including the characters the mojibake stands for.
  const clean = `// café — guard … “quoted”`;
  assert.deepStrictEqual(mojibakeFindings("fixture.cjs", clean), []);
});
