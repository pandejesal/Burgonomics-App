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
  BOOT_DEFAULT_DIST_RELATIVE_PATH,
  BOOT_GZIP_BUDGET_BYTES,
  BOOT_GZIP_BUDGET_BYTES_PRODUCTION,
  collectBootClosure,
  effectiveToleranceBytes,
  evaluateBootBudget,
  evaluateChunkBudgets,
  extractDynamicSpecifiers,
  extractStaticSpecifiers,
  main,
  measureChunkClosure,
  normalizeDistOption,
  parseBootBaseline,
  parseBootHtml,
  parseBudgetArgs,
  parseCliArgs,
  reportBaselineWriteDiff,
  runCli,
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
  chunks: {
    index: { gzipBytes: 120_000, chunkCount: 1 },
    "big-chunk": { gzipBytes: 100_000, chunkCount: 1 },
    "exact-chunk": { gzipBytes: 50_000, chunkCount: 1 },
    "small-chunk": { gzipBytes: 1_000, chunkCount: 1 },
  },
  defaultAllowanceBytes: 10_240,
  growthToleranceBytes: 8_192,
};

/**
 * Fixture whose absolute cap is wide enough for the 10% branch to bind on a
 * large chunk. The committed baseline keeps the tighter 8,192 cap; this exists
 * only to exercise both sides of `min(growthTolerance, max(1024, 10%))`.
 */
const proportionalBaselineFixture = {
  chunks: {
    "tiny-chunk": { gzipBytes: 198, chunkCount: 1 },
    "huge-chunk": { gzipBytes: 194_461, chunkCount: 1 },
  },
  defaultAllowanceBytes: 10_240,
  growthToleranceBytes: 20_000,
};

/** One measurement row, the shape measureChunkClosure returns. */
const measure = (name, gzipBytes, chunkCount = 1) => ({
  name,
  gzipBytes,
  chunkCount,
  chunks: Array.from({ length: chunkCount }, (_, index) => `assets/${name}-HASHHASH${index}.js`),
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

test("parseBootBaseline fails closed on malformed values and legacy bare numbers", () => {
  assert.throws(() => parseBootBaseline("[]"), /must be a JSON object/);
  assert.throws(() => parseBootBaseline({}), /chunks object/);
  assert.throws(() => parseBootBaseline({ chunks: { a: 150 } }), /a bare number/);
  assert.throws(() => parseBootBaseline({ chunks: { a: { gzipBytes: -1 } } }), /gzipBytes/);
  assert.throws(
    () => parseBootBaseline({ chunks: { a: { gzipBytes: 1.5, chunkCount: 1 } } }),
    /gzipBytes/,
  );
  assert.throws(
    () => parseBootBaseline({ chunks: { a: { gzipBytes: 1, chunkCount: 0 } } }),
    /chunkCount/,
  );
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
  const text = serializeBootBaseline([
    { name: "z-chunk", gzipBytes: 2, chunkCount: 1 },
    { name: "a-chunk", gzipBytes: 1, chunkCount: 2 },
  ]);
  assert.deepEqual(Object.keys(JSON.parse(text).chunks), ["a-chunk", "z-chunk"]);
  assert.match(JSON.parse(text)._note, /PR justification/);
  assert.deepEqual(
    [...parseBootBaseline(text).chunks],
    [
      ["a-chunk", { gzipBytes: 1, chunkCount: 2 }],
      ["z-chunk", { gzipBytes: 2, chunkCount: 1 }],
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
  assert.equal(decision.results[0].toleranceBytes, 8_192);
});

test("group membership change fails even when the summed gzip is identical", () => {
  const baseline = parseBootBaseline({
    chunks: { "index.esm": { gzipBytes: 150, chunkCount: 2 } },
    defaultAllowanceBytes: 10_240,
    growthToleranceBytes: 8_192,
  });
  const decision = evaluateChunkBudgets([measure("index.esm", 150, 1)], baseline);
  assert.equal(decision.pass, false, "one 150 B member must not satisfy a two-member baseline");
  assert.equal(decision.results[0].status, "membership-changed");
  assert.equal(decision.results[0].baselineChunkCount, 2);
  assert.equal(decision.results[0].chunkCount, 1);
  assert.equal(
    evaluateChunkBudgets([measure("index.esm", 150, 2)], baseline).pass,
    true,
    "the same two members still pass",
  );
});

test("effective tolerance is 10% of baseline, floored at 1 KiB and capped at the constant", () => {
  assert.equal(effectiveToleranceBytes(198, 8_192), 1_024);
  assert.equal(effectiveToleranceBytes(1_000, 8_192), 1_024);
  assert.equal(effectiveToleranceBytes(50_000, 8_192), 5_000);
  assert.equal(effectiveToleranceBytes(194_461, 8_192), 8_192, "the constant caps a large chunk");
  assert.equal(effectiveToleranceBytes(194_461, 20_000), 19_447, "10% binds below a wider cap");
});

test("a small chunk fails at +2,000 B while a large one passes at +19,000 B", () => {
  const baseline = parseBootBaseline(proportionalBaselineFixture);
  assert.equal(effectiveToleranceBytes(198, 20_000), 1_024);

  const small = evaluateChunkBudgets([measure("tiny-chunk", 198 + 2_000)], baseline);
  assert.equal(small.pass, false);
  assert.equal(small.results[0].status, "over");
  assert.equal(small.results[0].limitBytes, 198 + 1_024);

  const large = evaluateChunkBudgets([measure("huge-chunk", 194_461 + 19_000)], baseline);
  assert.equal(large.pass, true, "19,000 B is under 10% of 194,461 B");
  assert.equal(large.results[0].toleranceBytes, 19_447);
});

test("the committed cap keeps a large chunk to 8,192 B, so +19,000 still fails", () => {
  const baseline = parseBootBaseline({
    chunks: { "huge-chunk": { gzipBytes: 194_461, chunkCount: 1 } },
    defaultAllowanceBytes: 10_240,
    growthToleranceBytes: BOOT_BASELINE_GROWTH_TOLERANCE_BYTES,
  });
  assert.equal(
    evaluateChunkBudgets([measure("huge-chunk", 194_461 + 19_000)], baseline).pass,
    false,
  );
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
  assert.deepEqual(parseCliArgs([]), {
    budget: BOOT_GZIP_BUDGET_BYTES,
    writeBaseline: false,
    dist: BOOT_DEFAULT_DIST_RELATIVE_PATH,
  });
  assert.deepEqual(parseCliArgs(["--write-baseline"]), {
    budget: BOOT_GZIP_BUDGET_BYTES,
    writeBaseline: true,
    dist: BOOT_DEFAULT_DIST_RELATIVE_PATH,
  });
  assert.deepEqual(parseCliArgs(["--budget=1"]), {
    budget: 1,
    writeBaseline: false,
    dist: BOOT_DEFAULT_DIST_RELATIVE_PATH,
  });
  assert.throws(() => parseCliArgs(["--write-baselines"]), /unknown argument/);
});

test("parseCliArgs --dist selects the measured artifact and refuses to leave the repo", () => {
  // Production hosting publishes dist/mobile, not dist: the guard must be able
  // to measure either, with dist remaining the default.
  assert.deepEqual(parseCliArgs(["--dist=dist/mobile", "--budget=7"]), {
    budget: 7,
    writeBaseline: false,
    dist: "dist/mobile",
  });
  assert.equal(normalizeDistOption("dist\\mobile"), "dist/mobile", "Windows separators normalise");
  assert.equal(normalizeDistOption("./dist/mobile/"), "dist/mobile");

  for (const value of ["", "/abs/dist", "C:\\abs\\dist", "../outside", "dist/../../outside"]) {
    assert.throws(() => normalizeDistOption(value), /--dist/, `"${value}" must be rejected`);
  }
  assert.throws(() => parseCliArgs(["--dist="]), /--dist/);
  assert.throws(
    () => parseCliArgs(["--dist=dist/mobile", "--nope"]),
    /unknown argument --nope; expected --budget=<bytes>, --dist=<dir>, --profile=staging\|production or --write-baseline/,
  );
});

test("parseCliArgs --profile=production selects the calibrated release ceiling", () => {
  assert.equal(
    parseCliArgs(["--dist=dist/mobile", "--profile=production"]).budget,
    BOOT_GZIP_BUDGET_BYTES_PRODUCTION,
  );
  assert.equal(parseCliArgs(["--profile=staging"]).budget, BOOT_GZIP_BUDGET_BYTES);
  // An explicit --budget still wins for verification overrides.
  assert.equal(parseCliArgs(["--profile=production", "--budget=1"]).budget, 1);
  assert.throws(() => parseCliArgs(["--profile=qa"]), /unknown argument/);
  assert.throws(() => parseCliArgs(["--profile=production", "--write-baseline"]), /staging-mode/);
});

/** Write a minimal dist/ + scripts/ tree so `main` can run without a real build. */
function makeFixtureRepo(root, distDir = "dist") {
  const files = {
    [`${distDir}/index.html`]: '<script type="module" src="/assets/entry-AAAA1111.js"></script>\n',
    [`${distDir}/assets/entry-AAAA1111.js`]:
      'import "./vendor-BBBB2222.js";\nexport const entry = 1;\n',
    [`${distDir}/assets/vendor-BBBB2222.js`]: "export const vendor = 1;\n",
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
    for (const entry of baseline.chunks.values()) {
      assert.ok(Number.isInteger(entry.gzipBytes) && entry.gzipBytes > 0, "a measured gzip size");
      assert.equal(entry.chunkCount, 1, "each fixture group has one member");
    }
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
    assert.ok(
      checked.some((line) =>
        /^chunk\s+baseline\s+current\s+delta\s+tolerance\s+status$/.test(line),
      ),
    );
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

test("--dist measures the shipped artifact (dist/mobile) against the same baseline", () => {
  const root = makeFixtureRepo(mkdtempSync(path.join(tmpdir(), "boot-mobile-")));
  const previousExitCode = process.exitCode;
  process.exitCode = undefined;
  try {
    main(["--write-baseline"], { repoRoot: root, env: {}, log: () => {}, warn: () => {} });
    // The mobile config emits the same graph into dist/mobile; the guard must
    // gate that artifact too, which is what production hosting publishes.
    makeFixtureRepo(root, "dist/mobile");

    const { result, lines } = checkFixture(root, ["--dist=dist/mobile"]);
    assert.equal(result.pass, true, "the mobile artifact passes against the dist baseline");
    assert.ok(
      lines.some((line) => line.startsWith("Boot closure (dist/mobile):")),
      `the measured directory must be named; saw:\n${lines.join("\n")}`,
    );

    // One baseline covers both configs only while it is the canonical dist/
    // measurement, so a mobile-based regeneration must be refused.
    assert.throws(
      () => checkFixture(root, ["--write-baseline", "--dist=dist/mobile"]),
      /refuses --dist/,
    );
  } finally {
    process.exitCode = previousExitCode;
    rmSync(root, { recursive: true, force: true });
  }
});

test("--dist fails closed, naming the directory, when that artifact was not built", () => {
  const root = makeFixtureRepo(mkdtempSync(path.join(tmpdir(), "boot-mobile-missing-")));
  try {
    assert.throws(
      () =>
        main(["--dist=dist/mobile"], { repoRoot: root, env: {}, log: () => {}, warn: () => {} }),
      /dist\/mobile\/index\.html is missing/,
      "a missing mobile build must abort the guard, not silently measure dist/",
    );
    assert.throws(
      () => main(["--dist=../escape"], { repoRoot: root, env: {}, log: () => {}, warn: () => {} }),
      /--dist/,
      "an escaping directory must be rejected before any filesystem read",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runCli turns a missing baseline into exit 2 with one ERROR line and no stack", () => {
  const root = makeFixtureRepo(mkdtempSync(path.join(tmpdir(), "boot-baseline-exit2-")));
  const previousExitCode = process.exitCode;
  process.exitCode = undefined;
  const messages = [];
  try {
    const result = runCli([], {
      repoRoot: root,
      env: {},
      log: () => {},
      warn: (line) => messages.push(line),
    });
    assert.equal(result, undefined);
    assert.equal(process.exitCode, 2, "an unusable baseline is exit 2, not a budget failure");
    assert.equal(messages.length, 1, "exactly one ERROR line");
    assert.match(messages[0], /^ERROR: /);
    assert.match(messages[0], /is missing — regenerate it/);
    assert.doesNotMatch(messages[0], /\n\s+at /, "no stack trace");
  } finally {
    process.exitCode = previousExitCode;
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * Append filler so a chunk's gzip grows. Deterministic (fixed alphabet, fixed
 * repetition), so the measured delta is stable across runs.
 */
function growChunk(root, relative, repetitions = 40) {
  const absolute = path.join(root, relative);
  const filler = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789".repeat(repetitions);
  writeFileSync(absolute, `${readFileSync(absolute, "utf8")}\n// ${filler}\n`, "utf8");
}

/** Write a baseline, then run the guard with no flags, capturing its output. */
function checkFixture(root, argv = []) {
  const lines = [];
  const result = main(argv, {
    repoRoot: root,
    env: {},
    log: (line) => lines.push(line),
    warn: (line) => lines.push(line),
  });
  return { result, lines };
}

test("a lowered per-chunk ceiling fails main and sets exit code 1", () => {
  const root = makeFixtureRepo(mkdtempSync(path.join(tmpdir(), "boot-wiring-")));
  const previousExitCode = process.exitCode;
  process.exitCode = undefined;
  try {
    main(["--write-baseline"], { repoRoot: root, env: {}, log: () => {}, warn: () => {} });
    assert.equal(process.exitCode, undefined, "writing a baseline must not fail");

    // Lower one committed ceiling below the current measured value. With a
    // zero growth tolerance the ceiling is exact, so current-1 must fail.
    const baselinePath = path.join(root, "scripts", "boot-budget-baseline.json");
    const baselineJson = JSON.parse(readFileSync(baselinePath, "utf8"));
    const currentVendorBytes = baselineJson.chunks.vendor.gzipBytes;
    assert.ok(currentVendorBytes > 0, "the fixture vendor chunk must have a measured size");
    baselineJson.growthToleranceBytes = 0;
    baselineJson.chunks.vendor = { gzipBytes: currentVendorBytes - 1, chunkCount: 1 };
    writeFileSync(baselinePath, `${JSON.stringify(baselineJson, null, 2)}\n`, "utf8");

    const { result, lines } = checkFixture(root);
    assert.equal(result.pass, false, "the lowered ceiling must fail the run");
    assert.equal(process.exitCode, 1, "main must set exit code 1 on a per-chunk failure");
    assert.ok(lines.some((line) => /vendor.*OVER/.test(line)));
    assert.ok(lines.some((line) => /Boot chunk vendor is .* over its/.test(line)));
  } finally {
    process.exitCode = previousExitCode;
    rmSync(root, { recursive: true, force: true });
  }
});

test("--write-baseline names every increased chunk as old -> new", () => {
  const root = makeFixtureRepo(mkdtempSync(path.join(tmpdir(), "boot-diff-")));
  try {
    main(["--write-baseline"], { repoRoot: root, env: {}, log: () => {}, warn: () => {} });
    const baselinePath = path.join(root, "scripts", "boot-budget-baseline.json");
    const before = parseBootBaseline(readFileSync(baselinePath, "utf8"));

    growChunk(root, "dist/assets/entry-AAAA1111.js");
    growChunk(root, "dist/assets/vendor-BBBB2222.js");

    const { lines } = checkFixture(root, ["--write-baseline"]);
    const after = parseBootBaseline(readFileSync(baselinePath, "utf8"));

    for (const name of ["entry", "vendor"]) {
      const oldBytes = before.chunks.get(name).gzipBytes;
      const newBytes = after.chunks.get(name).gzipBytes;
      assert.ok(newBytes > oldBytes, `${name} must have grown for this test to mean anything`);
      assert.ok(
        lines.includes(
          `${name}: ${oldBytes.toLocaleString("en-US")} -> ${newBytes.toLocaleString("en-US")} ` +
            `(+${(newBytes - oldBytes).toLocaleString("en-US")})`,
        ),
        `${name} increase was not printed; saw:\n${lines.join("\n")}`,
      );
    }
    assert.ok(lines.includes("Baseline increases: 2"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("--write-baseline prints exactly one line when a single chunk grows", () => {
  const root = makeFixtureRepo(mkdtempSync(path.join(tmpdir(), "boot-diff-one-")));
  try {
    main(["--write-baseline"], { repoRoot: root, env: {}, log: () => {}, warn: () => {} });
    growChunk(root, "dist/assets/vendor-BBBB2222.js");

    const { lines } = checkFixture(root, ["--write-baseline"]);
    const increaseLines = lines.filter((line) => /^\S+: [\d,]+ -> [\d,]+ \(\+[\d,]+\)$/.test(line));
    assert.equal(
      increaseLines.length,
      1,
      `expected one increase line, saw ${increaseLines.length}`,
    );
    assert.match(increaseLines[0], /^vendor: /);
    assert.ok(lines.includes("Baseline increases: 1"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
