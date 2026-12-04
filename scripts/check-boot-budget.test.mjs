/**
 * Pure unit tests for the boot-budget parser/summarizer. No dist, no build, no
 * network: fixtures are in-memory HTML and chunk maps.
 *
 *   node --test scripts/check-boot-budget.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  BOOT_GZIP_BUDGET_BYTES,
  collectBootClosure,
  evaluateBootBudget,
  extractDynamicSpecifiers,
  extractStaticSpecifiers,
  parseBootHtml,
  parseBudgetArgs,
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
