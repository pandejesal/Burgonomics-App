/**
 * Customer web boot-budget guard.
 *
 * Measures the JavaScript a browser must download before the SPA can boot:
 * the entry `<script type="module">` in dist/index.html, every
 * `<link rel="modulepreload">`, and their static ES import graph. The entry's
 * own dynamic imports are roots too: src/mobile-entry.tsx awaits `./boot`
 * unconditionally during module evaluation, so it is boot cost, not a lazy
 * route. Dynamic imports deeper in the graph (route components) are NOT
 * followed — that is the code-splitting this guard protects. An accidentally
 * exported route component is pulled into a static graph root and shows up
 * here as a larger boot closure.
 *
 * Usage:
 *   npm run build -- --mode staging   # the CI web job; chunking is mode-independent
 *   node scripts/check-boot-budget.mjs
 *   node scripts/check-boot-budget.mjs --budget=0   # negative/verification override
 *
 * The exported functions are pure (filesystem and zlib stay in the CLI layer)
 * so `node --test scripts/check-boot-budget.test.mjs` needs no build output.
 */
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * GZIP bytes budget for the web boot closure, measured on 2026-12-04 at
 * commit 9b51611 with the CI build (`npm run build -- --mode staging`, no env
 * block, no credentials). Chunking is mode/env-independent, so this bounds the
 * production bundle too.
 *
 * The customer entry momentarily awaits `import("./boot")` before first
 * render (src/mobile-entry.tsx), so that dynamic import and its static closure
 * are measured here; router-lazy route chunks are not.
 *
 * Measured value: 30 chunks, 1,323,409 B raw / 412,918 B gzip. The budget is
 * that measurement plus ~10% headroom (454,210 B), rounded to a clean 455 KB.
 * It buys import cost, NOT new
 * features: a change that needs a larger boot closure must justify the change
 * in its PR by editing this constant (with a new measurement in the comment).
 * CI always runs with this default; the --budget flag exists for verification
 * and local experiments only.
 */
export const BOOT_GZIP_BUDGET_BYTES = 455_000;

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Strip leading slash, query and fragment so HTML hrefs and import specifiers share one key. */
function normalizeChunkPath(value) {
  return String(value).replace(/\\/g, "/").replace(/^\/+/, "").split(/[?#]/, 1)[0];
}

/** Read one attribute from an HTML tag, with either quote style. */
function tagAttribute(tag, name) {
  const match = tag.match(new RegExp(`\\b${name}\\s*=\\s*(["'])(.*?)\\1`, "i"));
  return match?.[2] ?? null;
}

/**
 * Find the module entry and the modulepreload roots in built index.html.
 * Classic scripts (theme-boot.js) and stylesheets are not part of this budget.
 * @param {string} html
 * @returns {{ entry: string, preloads: string[] }}
 */
export function parseBootHtml(html) {
  assert.equal(typeof html, "string", "index.html must be read as text");
  let entry = null;
  for (const [tag] of html.matchAll(/<script\b[^>]*>/gi)) {
    if (!/\btype\s*=\s*(["'])module\1/i.test(tag) || /\bnomodule\b/i.test(tag)) continue;
    const src = tagAttribute(tag, "src");
    if (!src) continue;
    assert.equal(entry, null, "index.html must declare exactly one module entry script");
    entry = normalizeChunkPath(src);
  }
  assert.ok(entry, 'index.html has no <script type="module"> entry');

  const preloads = [];
  for (const [tag] of html.matchAll(/<link\b[^>]*>/gi)) {
    if (!/\brel\s*=\s*(["'])modulepreload\1/i.test(tag)) continue;
    const href = tagAttribute(tag, "href");
    if (href) preloads.push(normalizeChunkPath(href));
  }
  return { entry, preloads: [...new Set(preloads)] };
}

/**
 * Static specifiers only: `import "x"`, `import ... from "x"` and
 * `export ... from "x"`. Dynamic `import("x")` is lazy and must not be counted.
 * @param {string} source
 * @returns {string[]}
 */
export function extractStaticSpecifiers(source) {
  assert.equal(typeof source, "string", "chunk source must be text");
  const matches = [];
  // `from "x"` covers static imports and re-exports. A bare `import "x"` has
  // no `from`. Requiring whitespace before the quote excludes `import("x")`.
  const patterns = [/\bfrom\s*(["'])([^"']+)\1/g, /(?:^|[;}\s])import\s*(["'])([^"']+)\1/g];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) matches.push([match.index, match[2]]);
  }
  return matches.sort((a, b) => a[0] - b[0]).map(([, specifier]) => specifier);
}

/** Dynamic `import("x")` specifiers in one chunk (lazy edges, used only at the entry). */
export function extractDynamicSpecifiers(source) {
  assert.equal(typeof source, "string", "chunk source must be text");
  return [...source.matchAll(/\bimport\s*\(\s*(["'])([^"']+)\1/g)].map((match) => match[2]);
}

/**
 * Resolve a local ES specifier to a dist-relative key. Bare specifiers (e.g.
 * an externalized package) return null — the built chunk map has no such file.
 * @returns {string | null}
 */
function resolveSpecifier(fromChunk, specifier) {
  if (specifier.startsWith("."))
    return normalizeChunkPath(path.posix.join(path.posix.dirname(fromChunk), specifier));
  if (specifier.startsWith("/")) return normalizeChunkPath(specifier);
  return null;
}

/**
 * Breadth-first walk of the boot closure. Pure: `chunks` maps dist-relative
 * path -> source text. Missing local dependencies throw instead of being
 * silently skipped, so a stale/truncated dist cannot produce a green check.
 * @param {string} html
 * @param {Map<string, string>} chunks
 * @returns {string[]} dist-relative chunk paths, in discovery order
 */
export function collectBootClosure(html, chunks) {
  const { entry, preloads } = parseBootHtml(html);
  const entrySource = chunks.get(entry);
  assert.ok(entrySource !== undefined, `boot chunk ${entry} is missing from the build output`);
  // The entry awaits its dynamic boot import at module evaluation; only the
  // entry's dynamic imports are eager. Deeper dynamic imports stay lazy.
  const eagerDynamic = extractDynamicSpecifiers(entrySource)
    .map((specifier) => resolveSpecifier(entry, specifier))
    .filter((resolved) => resolved !== null);
  const queue = [entry, ...preloads, ...eagerDynamic];
  const visited = new Set();
  const closure = [];

  while (queue.length > 0) {
    const chunk = queue.shift();
    if (visited.has(chunk)) continue;
    visited.add(chunk);
    const source = chunks.get(chunk);
    assert.ok(source !== undefined, `boot chunk ${chunk} is missing from the build output`);
    closure.push(chunk);

    for (const specifier of extractStaticSpecifiers(source)) {
      const resolved = resolveSpecifier(chunk, specifier);
      if (resolved === null) continue;
      if (!chunks.has(resolved))
        throw new Error(`static import ${specifier} from ${chunk} resolves to missing ${resolved}`);
      if (!visited.has(resolved)) queue.push(resolved);
    }
  }
  return closure;
}

/**
 * Sum raw/gzip bytes. `gzipSize` is injectable so tests need no real build.
 * @param {string[]} chunkPaths
 * @param {Map<string, Buffer>} bytesByChunk
 * @param {(bytes: Buffer, chunkPath: string) => number} [gzipSize]
 */
export function summarizeBootClosure(
  chunkPaths,
  bytesByChunk,
  gzipSize = (bytes) => gzipSync(bytes, { level: 9 }).length,
) {
  let rawBytes = 0;
  let gzipBytes = 0;
  const counted = new Set();
  for (const chunk of chunkPaths) {
    if (counted.has(chunk)) continue;
    counted.add(chunk);
    const bytes = bytesByChunk.get(chunk);
    assert.ok(bytes !== undefined, `cannot size boot chunk ${chunk}: not in the build output`);
    rawBytes += bytes.length;
    gzipBytes += gzipSize(bytes, chunk);
  }
  return { chunkCount: counted.size, rawBytes, gzipBytes };
}

/** Budget decision. Kept pure so the negative case is unit-testable. */
export function evaluateBootBudget(gzipBytes, budgetBytes) {
  assert.ok(
    Number.isFinite(budgetBytes) && budgetBytes >= 0,
    "budget must be a non-negative number",
  );
  return {
    pass: gzipBytes <= budgetBytes,
    overByBytes: Math.max(0, gzipBytes - budgetBytes),
    headroomBytes: Math.max(0, budgetBytes - gzipBytes),
  };
}

/** `--budget=<bytes>` is a verification override; CI uses the default. */
export function parseBudgetArgs(argv, defaultBudget = BOOT_GZIP_BUDGET_BYTES) {
  let budget = defaultBudget;
  for (const arg of argv) {
    const match = /^--budget=(\d+)$/.exec(arg);
    assert.ok(match, `unknown argument ${arg}; expected --budget=<bytes>`);
    budget = Number(match[1]);
  }
  return budget;
}

/** Read every built JS chunk into a dist-relative map. */
function readBuiltChunks(distDir) {
  const chunks = new Map();
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(absolute);
      else if (entry.name.endsWith(".js")) {
        const key = path.relative(distDir, absolute).split(path.sep).join("/");
        chunks.set(key, readFileSync(absolute));
      }
    }
  };
  walk(distDir);
  return chunks;
}

export function main(argv = process.argv.slice(2)) {
  const budget = parseBudgetArgs(argv);
  const distDir = path.join(REPO_ROOT, "dist");
  assert.ok(
    readdirSync(distDir, { withFileTypes: true }).some((entry) => entry.name === "index.html"),
    "dist/index.html is missing — run `npm run build` before checking the boot budget",
  );

  const html = readFileSync(path.join(distDir, "index.html"), "utf8");
  const builtChunks = readBuiltChunks(distDir);
  const sourceByChunk = new Map(
    [...builtChunks].map(([name, bytes]) => [name, bytes.toString("utf8")]),
  );
  const closure = collectBootClosure(html, sourceByChunk);
  const summary = summarizeBootClosure(closure, builtChunks);
  const decision = evaluateBootBudget(summary.gzipBytes, budget);

  console.log(
    `Boot closure: ${summary.chunkCount} chunks, ${summary.rawBytes.toLocaleString("en-US")} B raw, ${summary.gzipBytes.toLocaleString("en-US")} B gzip`,
  );
  console.log(
    `Budget: ${budget.toLocaleString("en-US")} B gzip — ${decision.pass ? "PASS" : "FAIL"}` +
      (decision.pass
        ? ` (${decision.headroomBytes.toLocaleString("en-US")} B headroom)`
        : ` (over by ${decision.overByBytes.toLocaleString("en-US")} B)`),
  );
  if (!decision.pass) {
    console.error(
      "Boot closure exceeds its gzip budget. Reducing imports/code-splitting is the fix; " +
        "raising the budget is a documented PR decision (edit BOOT_GZIP_BUDGET_BYTES).",
    );
    process.exitCode = 1;
  }
  return summary;
}

// Running under `node --test` imports this file; do not measure a build there.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
