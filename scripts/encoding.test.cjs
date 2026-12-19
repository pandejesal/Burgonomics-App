"use strict";
/**
 * Encoding guard for the executable scripts, workflow tests, workflow YAML,
 * root config files and operator docs (W8-R2-F7, extended by W19-R2-F3 and
 * W24-R2-F04).
 *
 * A mis-decoded UTF-8 em dash / ellipsis / accented letter does not break a
 * script, so it survives review: `scripts/validate-ios-workflow.test.cjs`
 * carried 25 lines of a cp1252-round-tripped em dash (U+00E2 U+20AC U+201D)
 * instead of U+2014, plus one ellipsis, one left-right arrow and one en dash.
 * The text renders as garbage in editors, CI logs and reviewer diffs, and a
 * search for the real character silently misses it.
 *
 * Wave 18 corrupted `tests/ci/customer-emulator-lane.workflow.test.mjs`, which
 * the original scripts-only scan could not see, so the scan now also covers
 * tests/ci/**, .github/workflows/*.yml and the root config files. It also flags
 * Han/kana characters: these sources are English-only, so a CJK character is a
 * paste accident, not copy.
 *
 * The scripts scan covers every executable extension in scripts/, not only
 * Node's `.cjs`/`.mjs`: the Python release helpers and the plain JS/TS tooling
 * live in the same directory and were invisible to it. Real non-ASCII copy
 * (₹, emoji) is not a finding; only mojibake, CJK and a BOM are.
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

/**
 * Han, Hiragana and Katakana, written as escapes so this file stays clean under
 * its own scan. Every scanned target is English-only source or docs: a CJK
 * character there is a paste accident.
 */
const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

const BOM = String.fromCharCode(0xfeff);

/** Offending `file:line` entries for one file's text. */
function encodingFindings(relative, text) {
  const findings = [];
  text.split(/\r?\n/).forEach((line, index) => {
    for (const { label, needle } of MOJIBAKE) {
      if (line.includes(needle)) findings.push(`${relative}:${index + 1}: ${label}`);
    }
    if (CJK.test(line))
      findings.push(`${relative}:${index + 1}: CJK character in English-only text`);
  });
  if (text.startsWith(BOM)) findings.push(`${relative}:1: UTF-8 BOM`);
  return findings;
}

/** Repo-relative path of an absolute path, always with forward slashes. */
function relativePath(absolute) {
  return path.relative(ROOT, absolute).split(path.sep).join("/");
}

/** Recursively collect files under `dir` whose name matches `pattern`. */
function walkFiles(dir, pattern, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, pattern, out);
    else if (pattern.test(entry.name)) out.push(full);
  }
  return out;
}

/**
 * Scanned files that already carry a UTF-8 BOM. YAML permits a BOM at the start
 * of a stream and GitHub Actions parses these workflows, which this guard's
 * owner does not edit. Only the BOM finding is excused for these exact paths:
 * mojibake and CJK still fail, and a BOM anywhere else still fails. Drop an
 * entry when the file is cleaned.
 */
const BOM_ALLOWED = new Set([".github/workflows/ci.yml", ".github/workflows/ios-build.yml"]);

/** Findings for repo-relative paths. */
function findingsFor(relatives) {
  return relatives.flatMap((relative) =>
    encodingFindings(relative, fs.readFileSync(path.join(ROOT, relative), "utf8")).filter(
      (finding) => !(BOM_ALLOWED.has(relative) && finding === `${relative}:1: UTF-8 BOM`),
    ),
  );
}

/**
 * Script extensions scanned in scripts/: Node scripts of both module systems,
 * plain JS and TS tooling, and the Python release helpers. A `.py` file is as
 * executable as a `.cjs` one, and an unscanned extension is where corruption
 * survives review.
 */
const SCRIPT_FILE = /\.(?:cjs|mjs|js|ts|py)$/;

test("scripts carry no mojibake, BOM or CJK", () => {
  const files = fs
    .readdirSync(SCRIPTS, { withFileTypes: true })
    .filter((entry) => entry.isFile() && SCRIPT_FILE.test(entry.name))
    .map((entry) => entry.name)
    .sort();
  assert.ok(files.length >= 20, `only ${files.length} script files scanned — the guard is vacuous`);

  // Non-vacuity per language: every extension in the glob is represented by a
  // real file, so a typo in the pattern cannot silently narrow the scan.
  for (const expected of [
    "check-boot-budget.mjs",
    "generate_presentation.py",
    "patch-ios-spm.js",
    "render-legal-facts.ts",
    "validate-release-pipeline.test.cjs",
  ]) {
    assert.ok(files.includes(expected), `${expected} must be scanned`);
  }

  const findings = findingsFor(files.map((name) => `scripts/${name}`));
  assert.deepStrictEqual(
    findings,
    [],
    "scripts must be UTF-8 with real dashes/ellipses, not cp1252 mojibake:\n" + findings.join("\n"),
  );
});

test("operator docs carry no mojibake, BOM or CJK", () => {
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

  const findings = findingsFor(files);
  assert.deepStrictEqual(
    findings,
    [],
    "docs must be UTF-8 with real dashes/ellipses, not cp1252 mojibake:\n" + findings.join("\n"),
  );
});

test("tests/ci, workflow YAML and root config files carry no mojibake, BOM or CJK", () => {
  const ciDir = path.join(ROOT, "tests", "ci");
  const ciFiles = walkFiles(ciDir, /\.(?:mjs|ts)$/).map(relativePath);
  const workflowFiles = fs
    .readdirSync(path.join(ROOT, ".github", "workflows"))
    .filter((name) => /\.ya?ml$/.test(name))
    .map((name) => `.github/workflows/${name}`);
  const rootConfigFiles = fs
    .readdirSync(ROOT, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(?:cjs|mjs|js|ts|tsx|json|ya?ml)$/.test(entry.name))
    .map((entry) => entry.name);

  const files = [...ciFiles, ...workflowFiles, ...rootConfigFiles].sort();
  assert.ok(files.length >= 10, `only ${files.length} files scanned — the guard is vacuous`);

  // Wave 18's corruption lived in tests/ci: every file there must stay covered.
  for (const name of fs.readdirSync(ciDir)) {
    if (/\.(?:mjs|ts)$/.test(name))
      assert.ok(files.includes(`tests/ci/${name}`), `tests/ci/${name} must be scanned`);
  }
  assert.ok(workflowFiles.length >= 5, "every workflow YAML file must be scanned");

  const findings = findingsFor(files);
  assert.deepStrictEqual(
    findings,
    [],
    "workflow tests, workflow YAML and root configs must be clean UTF-8 English-only text:\n" +
      findings.join("\n"),
  );
});

test("the detector is not vacuous: mojibake and CJK samples are caught, clean text is not", () => {
  const emDashMojibake = String.fromCharCode(0xe2, 0x20ac, 0x201d); // cp1252 em dash
  const eAcuteMojibake = String.fromCharCode(0xc3, 0xa9); // cp1252 e-acute
  const han = String.fromCharCode(0x4e2d, 0x6587); // Han text, never typed literally
  const sample = `// caf${eAcuteMojibake} ${emDashMojibake} ${han} guard`;
  const found = encodingFindings("tests/ci/fixture.workflow.test.mjs", sample);
  assert.ok(found.length >= 3, `the sample must be flagged, saw ${found.length}: ${found}`);

  // Real UTF-8 text, including the characters the mojibake stands for.
  const clean = `// café — guard … “quoted”`;
  assert.deepStrictEqual(encodingFindings("tests/ci/fixture.workflow.test.mjs", clean), []);

  // A BOM is a real finding (the workflow allowlist excuses it only there).
  assert.deepStrictEqual(encodingFindings("tests/ci/fixture.workflow.test.mjs", BOM + "// x"), [
    "tests/ci/fixture.workflow.test.mjs:1: UTF-8 BOM",
  ]);

  // The scripts scan now includes Python, JS and TS beside the Node scripts:
  // a corrupted .py must be flagged exactly like a .cjs one.
  const pyFindings = encodingFindings("scripts/fixture.py", `# ${han} caf${eAcuteMojibake}`);
  assert.ok(
    pyFindings.some((finding) => finding.includes("CJK character")),
    `a .py script with CJK text must be flagged: ${pyFindings}`,
  );
  assert.ok(
    pyFindings.some((finding) => finding.includes("double-encoded accented letter")),
    `a .py script with mojibake must be flagged: ${pyFindings}`,
  );
});
