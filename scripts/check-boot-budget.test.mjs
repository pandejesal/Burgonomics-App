/**
 * Pure unit tests for the boot-budget parser/summarizer and the per-chunk
 * baseline. No dist, no build, no network: fixtures are in-memory HTML and
 * chunk maps, plus a throwaway temp directory for the `--write-baseline` path.
 *
 *   node --test scripts/check-boot-budget.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  BOOT_BASELINE_DEFAULT_ALLOWANCE_BYTES,
  BOOT_BASELINE_GROWTH_TOLERANCE_BYTES,
  BOOT_GZIP_BUDGET_BYTES,
  collectBootClosure,
  evaluateBootBudget,
  evaluateChunkBudgets,
  extractDynamicSpecifiers,
  extractStaticSpecifiers,
  main,
  measureChunkClosure,
  parseBootBaseline,
  parseBootHtml,
  parseBudgetArgs,
  parseCliArgs,
  serializeBootBaseline,
  stableChunkName,
  summarizeBootClosure,
} from "./check-boot-budget.mjs";

const fixtureHtml = `<!doctype html>
  <script src="/theme-boot.js"></script>
  <script nomodule src="/assets/legacy.js"></script>
  <link rel="stylesheet" href="/assets/index.css" />
  <script type="module" crossorigin src="/assets/entry-HASH.js"></script>
  <link href='/assets/preload-HASH.js' rel="modulepreload" crossorigin />
  <link rel="modulepreload" href="/assets/preload-HASH.js" />
`;

/** Deterministic fake gzip: twice the input length, just to make sums visible. */
const fakeGzip = (bytes) => bytes.length * 2;
const bytes = (text) => Buffer.from(text, "utf8");

test("parseBootHtml reads the module entry and modulepreloads, ignoring classic scripts", () => {
  assert.deepEqual(parseBootHtml(fixtureHtml), {
    entry: "assets/entry-HASH.js",
    preloads: ["assets/preload-HASH.js"],
  });
});

test("parseBootHtml fails closed when no module entry exists", () => {
  assert.throws(
    () => parseBootHtml('<script src="/assets/entry.js"></script>'),
    /no <script type="module">/,
  );
  assert.throws(
    () =>
      parseBootHtml(
        '<script type="module" src="/a.js"></script><script type="module" src="/b.js"></script>',
      ),
    /exactly one module entry/,
  );
});

test("static specifier extraction keeps imports and re-exports, drops dynamic ones", () => {
  const source = `
    import "assets/side-effect.js";
    import { a } from "./a.js";
    export { b } from '../b.js';
    const lazy = () => import("./route.js");
    const deps = ["assets/not-an-import.js"];
  `;
  assert.deepEqual(extractStaticSpecifiers(source), ["assets/side-effect.js", "./a.js", "../b.js"]);
  assert.deepEqual(extractDynamicSpecifiers(source), ["./route.js"]);
});

test("includes the entry's awaited import('./boot') but not router-lazy route chunks", () => {
  const chunks = new Map([
    ["assets/entry.js", 'import "./runtime.js"; import("./boot.js");'],
    ["assets/runtime.js", 'export { x } from "./shared.js"; import("external-pkg");'],
    ["assets/boot.js", 'import "./shared.js"; import("./route.js");'],
    ["assets/shared.js", 'import "./entry.js";'], // cycle must not loop
    ["assets/route.js", 'import "./heavy.js";'], // must stay lazy
    ["assets/heavy.js", "export const heavy = 1;"],
  ]);
  const closure = collectBootClosure(
    fixtureHtml.replace(/entry-HASH/g, "entry").replace(/preload-HASH/g, "runtime"),
    chunks,
  );
  assert.deepEqual(closure, [
    "assets/entry.js",
    "assets/runtime.js",
    "assets/boot.js",
    "assets/shared.js",
  ]);
  assert.ok(closure.includes("assets/boot.js"), "the awaited boot import is pre-paint cost");
  assert.ok(!closure.includes("assets/route.js"), "a dynamic import reached from boot stays lazy");
});

test("collectBootClosure throws instead of silently undercounting a missing local chunk", () => {
  const chunks = new Map([
    ["assets/entry.js", 'import "./gone.js";'],
    ["assets/preload.js", ""],
  ]);
  const html = fixtureHtml.replace(/entry-HASH/g, "entry").replace(/preload-HASH/g, "preload");
  assert.throws(() => collectBootClosure(html, chunks), /resolves to missing assets\/gone\.js/);
});

test("summarizeBootClosure sums raw and gzip bytes once per chunk", () => {
  const sizes = new Map([
    ["assets/a.js", bytes("1234")],
    ["assets/b.js", bytes("56789")],
  ]);
  assert.deepEqual(
    summarizeBootClosure(["assets/a.js", "assets/b.js", "assets/a.js"], sizes, fakeGzip),
    {
      chunkCount: 2,
      rawBytes: 9,
      gzipBytes: 18,
    },
  );
  assert.throws(
    () => summarizeBootClosure(["assets/missing.js"], sizes, fakeGzip),
    /not in the build output/,
  );
});

test("budget passes at equality and fails below it, including the --budget=0 override", () => {
  assert.deepEqual(evaluateBootBudget(413_268, BOOT_GZIP_BUDGET_BYTES), {
    pass: true,
    overByBytes: 0,
    headroomBytes: BOOT_GZIP_BUDGET_BYTES - 413_268,
  });
  assert.equal(evaluateBootBudget(413_268, 413_268).pass, true);
  const lowered = evaluateBootBudget(413_268, parseBudgetArgs(["--budget=0"]));
  assert.equal(lowered.pass, false);
  assert.equal(lowered.overByBytes, 413_268);
  assert.equal(parseBudgetArgs([]), BOOT_GZIP_BUDGET_BYTES, "CI uses the default budget");
  assert.throws(() => parseBudgetArgs(["--budget=abc"]), /unknown argument/);
});

/* ------------------------------------------------------------------------- *
 * Per-chunk ceilings (scripts/boot-budget-baseline.json)
 * ------------------------------------------------------------------------- */

const baselineFixture = {
  chunks: { index: 120_000, "big-chunk": 100_000, "exact-chunk": 50_000, "small-chunk": 1_000 },
  defaultAllowanceBytes: 10_240,
  growthToleranceBytes: 8_192,
};

/** One measurement row, the shape measureChunkClosure returns. */
const measure = (name, gzipBytes) => ({
  name,
  gzipBytes,
  chunkCount: 1,
  chunks: [`assets/${name}-HASHHASH.js`],
});

test("stableChunkName strips the content hash and keeps unhashed names", () => {
  assert.equal(stableChunkName("assets/vendor-react-CuAnhsFw.js"), "vendor-react");
  assert.equal(
    stableChunkName("/assets/orders._orderId.track-rydrYYE5.js"),
    "orders._orderId.track",
  );
  assert.equal(stableChunkName("assets/index.esm-C-M_kzXv.js"), "index.esm");
  assert.equal(stableChunkName("assets/theme-boot.js"), "theme-boot");
  assert.equal(stableChunkName("assets/index.js"), "index");
  assert.throws(() => stableChunkName("assets/.js"), /cannot derive a stable name/);
});

test("measureChunkClosure sums chunks sharing a stable name and sorts by size", () => {
  const gzipByChunk = new Map([
    ["assets/index.esm-aaaaaaaa.js", 100],
    ["assets/index.esm-bbbbbbbb.js", 50],
    ["assets/boot-cccccccc.js", 200],
  ]);
  const measured = measureChunkClosure([...gzipByChunk.keys()], gzipByChunk);
  assert.deepEqual(
    measured.map(({ name, gzipBytes, chunkCount }) => ({ name, gzipBytes, chunkCount })),
    [
      { name: "boot", gzipBytes: 200, chunkCount: 1 },
      { name: "index.esm", gzipBytes: 150, chunkCount: 2 },
    ],
    "a hash-only rebuild must not read as a new chunk",
  );
  assert.throws(
    () => measureChunkClosure(["assets/ghost-aaaaaaaa.js"], gzipByChunk),
    /no gzip size was supplied/,
  );
});

test("parseBootBaseline fails closed on malformed values", () => {
  assert.throws(() => parseBootBaseline("[]"), /must be a JSON object/);
  assert.throws(() => parseBootBaseline({}), /chunks object/);
  assert.throws(() => parseBootBaseline({ chunks: { a: -1 } }), /non-negative integer/);
  assert.throws(() => parseBootBaseline({ chunks: { a: 1.5 } }), /non-negative integer/);
  assert.throws(
    () => parseBootBaseline({ chunks: {}, growthToleranceBytes: -1 }),
    /growthToleranceBytes/,
  );
  const parsed = parseBootBaseline(
    '{"chunks":{},"defaultAllowanceBytes":0,"growthToleranceBytes":0}',
  );
  assert.equal(parsed.chunks.size, 0);
  assert.equal(parsed.defaultAllowanceBytes, 0);
  assert.equal(parsed.growthToleranceBytes, 0);
});

test("serializeBootBaseline sorts names and round-trips through parseBootBaseline", () => {
  const text = serializeBootBaseline(
    new Map([
      ["z-chunk", 2],
      ["a-chunk", 1],
    ]),
  );
  assert.deepEqual(Object.keys(JSON.parse(text).chunks), ["a-chunk", "z-chunk"]);
  assert.match(JSON.parse(text)._note, /PR justification/);
  assert.deepEqual(
    [...parseBootBaseline(text).chunks],
    [
      ["a-chunk", 1],
      ["z-chunk", 2],
    ],
  );
  assert.equal(JSON.parse(text).defaultAllowanceBytes, BOOT_BASELINE_DEFAULT_ALLOWANCE_BYTES);
  assert.equal(JSON.parse(text).growthToleranceBytes, BOOT_BASELINE_GROWTH_TOLERANCE_BYTES);
});

test("a chunk over its per-chunk tolerance fails even while the total budget passes", () => {
  const measurements = [measure("index", 120_000), measure("big-chunk", 108_193)];
  const total = 120_000 + 108_193;
  assert.equal(
    evaluateBootBudget(total, BOOT_GZIP_BUDGET_BYTES).pass,
    true,
    "the total alone has headroom — that is the gap the baseline closes",
  );
  const decision = evaluateChunkBudgets(measurements, parseBootBaseline(baselineFixture));
  assert.equal(decision.pass, false);
  const offending = decision.results.find((result) => result.name === "big-chunk");
  assert.equal(offending.status, "over");
  assert.equal(offending.limitBytes, 100_000 + 8_192);
  assert.equal(offending.deltaBytes, 8_193);
  assert.equal(decision.results.find((result) => result.name === "index").status, "ok");
});

test("a chunk exactly at its tolerance passes", () => {
  const decision = evaluateChunkBudgets(
    [measure("big-chunk", 100_000 + 8_192)],
    parseBootBaseline(baselineFixture),
  );
  assert.equal(decision.pass, true);
  assert.equal(decision.results[0].status, "grown");
  assert.equal(decision.results[0].deltaBytes, 8_192);
});

test("a new chunk within the default allowance passes, one byte over fails as undeclared", () => {
  const baseline = parseBootBaseline(baselineFixture);
  const small = evaluateChunkBudgets([measure("brand-new", 10_240)], baseline);
  assert.equal(small.pass, true);
  assert.equal(small.results[0].status, "new");
  assert.equal(small.results[0].baselineBytes, null);

  const large = evaluateChunkBudgets([measure("heavy-widget", 10_241)], baseline);
  assert.equal(large.pass, false);
  assert.equal(large.results[0].status, "undeclared");
  assert.match(large.results[0].name, /heavy-widget/);
});

test("parseCliArgs only turns on baseline writing when asked explicitly", () => {
  assert.deepEqual(parseCliArgs([]), { budget: BOOT_GZIP_BUDGET_BYTES, writeBaseline: false });
  assert.deepEqual(parseCliArgs(["--write-baseline"]), {
    budget: BOOT_GZIP_BUDGET_BYTES,
    writeBaseline: true,
  });
  assert.deepEqual(parseCliArgs(["--budget=1"]), { budget: 1, writeBaseline: false });
  assert.throws(() => parseCliArgs(["--write-baselines"]), /unknown argument/);
});

/** Write a minimal dist/ + scripts/ tree so `main` can run without a real build. */
function makeFixtureRepo(root) {
  const files = {
    "dist/index.html": '<script type="module" src="/assets/entry-AAAA1111.js"></script>\n',
    "dist/assets/entry-AAAA1111.js": 'import "./vendor-BBBB2222.js";\nexport const entry = 1;\n',
    "dist/assets/vendor-BBBB2222.js": "export const vendor = 1;\n",
  };
  for (const [relative, content] of Object.entries(files)) {
    const absolute = path.join(root, relative);
    mkdirSync(path.dirname(absolute), { recursive: true });
    writeFileSync(absolute, content, "utf8");
  }
  mkdirSync(path.join(root, "scripts"), { recursive: true });
  return root;
}

test("--write-baseline writes the measured closure, passes, and then gates on it", () => {
  const root = makeFixtureRepo(mkdtempSync(path.join(tmpdir(), "boot-baseline-")));
  const previousExitCode = process.exitCode;
  process.exitCode = undefined;
  try {
    const written = [];
    const result = main(["--write-baseline"], {
      repoRoot: root,
      env: {},
      log: (line) => written.push(line),
      warn: (line) => written.push(line),
    });
    assert.equal(result.pass, true);
    assert.equal(process.exitCode, undefined, "--write-baseline must not fail");
    assert.ok(written.some((line) => line.includes("Baseline written")));

    const baselinePath = path.join(root, "scripts", "boot-budget-baseline.json");
    assert.ok(existsSync(baselinePath), "the baseline file must be created");
    const baseline = parseBootBaseline(readFileSync(baselinePath, "utf8"));
    assert.deepEqual([...baseline.chunks.keys()].sort(), ["entry", "vendor"]);
    for (const bytes of baseline.chunks.values())
      assert.ok(Number.isInteger(bytes) && bytes > 0, "each entry is a measured gzip size");
    assert.equal(baseline.defaultAllowanceBytes, BOOT_BASELINE_DEFAULT_ALLOWANCE_BYTES);
    assert.equal(baseline.growthToleranceBytes, BOOT_BASELINE_GROWTH_TOLERANCE_BYTES);

    // Round trip: the file just written accepts the same build and prints the table.
    const checked = [];
    const check = main([], {
      repoRoot: root,
      env: {},
      log: (line) => checked.push(line),
      warn: (line) => checked.push(line),
    });
    assert.equal(check.pass, true);
    assert.equal(process.exitCode, undefined);
    assert.ok(checked.some((line) => /^chunk\s+baseline\s+current\s+delta\s+status$/.test(line)));
    assert.ok(checked.some((line) => line.includes("entry") && line.includes("ok")));
  } finally {
    process.exitCode = previousExitCode;
    rmSync(root, { recursive: true, force: true });
  }
});

test("--write-baseline refuses to run in CI", () => {
  const root = makeFixtureRepo(mkdtempSync(path.join(tmpdir(), "boot-baseline-ci-")));
  try {
    assert.throws(
      () => main(["--write-baseline"], { repoRoot: root, env: { CI: "true" }, log: () => {} }),
      /must not run in CI/,
    );
    assert.equal(
      existsSync(path.join(root, "scripts", "boot-budget-baseline.json")),
      false,
      "a refused run must not leave a baseline behind",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the check fails closed when the committed baseline is missing", () => {
  const root = makeFixtureRepo(mkdtempSync(path.join(tmpdir(), "boot-baseline-missing-")));
  try {
    assert.throws(
      () => main([], { repoRoot: root, env: {}, log: () => {}, warn: () => {} }),
      /is missing — regenerate it/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
