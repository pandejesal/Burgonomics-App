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
 * Two gates run here:
 *   1. the total pre-paint gzip closure against BOOT_GZIP_BUDGET_BYTES, and
 *   2. every individual chunk against its entry in
 *      scripts/boot-budget-baseline.json (plus a growth tolerance), which is
 *      what catches a single ~15 kB chunk sneaking in under the total's ~10%
 *      headroom.
 *
 * Usage:
 *   npm run build -- --mode staging   # the CI web job; chunking is mode-independent
 *   node scripts/check-boot-budget.mjs
 *   node scripts/check-boot-budget.mjs --budget=0   # negative/verification override
 *   node scripts/check-boot-budget.mjs --write-baseline  # regenerate the per-chunk baseline (never CI)
 *
 * The exported functions are pure (filesystem and zlib stay in the CLI layer)
 * so `node --test scripts/check-boot-budget.test.mjs` needs no build output.
 */
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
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

/**
 * Per-chunk ceilings, measured from the same build as the total above and
 * stored in scripts/boot-budget-baseline.json. A chunk with no baseline entry
 * is only allowed under `defaultAllowanceBytes`; a listed chunk may grow by at
 * most `growthToleranceBytes` before the guard fails.
 *
 * These are defaults for a baseline file that omits the keys. The committed
 * file states both explicitly so the policy is visible in review.
 */
export const BOOT_BASELINE_DEFAULT_ALLOWANCE_BYTES = 10_240;
export const BOOT_BASELINE_GROWTH_TOLERANCE_BYTES = 8_192;

/** Repo-relative path of the committed per-chunk baseline. */
export const BOOT_BASELINE_RELATIVE_PATH = "scripts/boot-budget-baseline.json";

/**
 * Why this file exists and what changing it means. JSON has no comments, so
 * the baseline carries it under `_note`; a reviewer reads it in every diff.
 */
export const BOOT_BASELINE_NOTE =
  "Per-chunk gzip ceilings for the customer web boot closure, measured by " +
  "scripts/check-boot-budget.mjs. Keys are built chunk filenames with the content hash stripped " +
  "(vendor-react-CuAnhsFw.js -> vendor-react); chunks that share a stable name are summed. A listed " +
  "chunk may grow by at most growthToleranceBytes over its value here even while the total budget has " +
  "headroom; a chunk that is not listed may appear only if it is <= defaultAllowanceBytes gzip. " +
  "Raising a value, or adding a chunk, needs a PR justification: explain the pre-paint cost in the PR, " +
  "then regenerate with `node scripts/check-boot-budget.mjs --write-baseline` (never run by CI).";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Strip leading slash, query and fragment so HTML hrefs and import specifiers share one key. */
function normalizeChunkPath(value) {
  return String(value).replace(/\\/g, "/").replace(/^\/+/, "").split(/[?#]/, 1)[0];
}

/**
 * Stable identity of a built chunk for the baseline: the filename without its
 * Vite content hash. `assets/vendor-react-CuAnhsFw.js` -> `vendor-react`;
 * `assets/theme-boot.js` -> `theme-boot`. Pure and deterministic, so the same
 * chunk keeps one key across every build.
 *
 * A name that already ends in `-` + 8 hash characters is stripped again, which
 * is intentional: the result stays stable, which is all the baseline needs.
 * @param {string} chunkPath
 * @returns {string}
 */
export function stableChunkName(chunkPath) {
  assert.equal(typeof chunkPath, "string", "chunk path must be text");
  const base = path.posix.basename(normalizeChunkPath(chunkPath)).replace(/\.m?js$/, "");
  assert.ok(base.length > 0, `cannot derive a stable name from ${chunkPath}`);
  const withoutHash = base.replace(/-[A-Za-z0-9_-]{8}$/, "");
  return withoutHash.length > 0 ? withoutHash : base;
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

/**
 * Group the boot closure by stable name with gzip bytes summed per group.
 * Vite emits several `index.esm-<hash>.js` files, so summing (rather than
 * failing on a duplicate key) keeps one baseline entry per stable name and
 * makes a hash-only rebuild read as "no change".
 * @param {string[]} chunkPaths dist-relative paths in the boot closure
 * @param {Map<string, number>} gzipBytesByChunk measured gzip size per chunk
 * @returns {{ name: string, gzipBytes: number, chunkCount: number, chunks: string[] }[]}
 *   sorted by gzip bytes descending, then by name
 */
export function measureChunkClosure(chunkPaths, gzipBytesByChunk) {
  const byName = new Map();
  for (const chunkPath of new Set(chunkPaths)) {
    const gzipBytes = gzipBytesByChunk.get(chunkPath);
    assert.ok(
      Number.isInteger(gzipBytes) && gzipBytes >= 0,
      `cannot measure boot chunk ${chunkPath}: no gzip size was supplied`,
    );
    const name = stableChunkName(chunkPath);
    const group = byName.get(name);
    if (group === undefined) {
      byName.set(name, { name, gzipBytes, chunkCount: 1, chunks: [chunkPath] });
    } else {
      byName.set(name, {
        name,
        gzipBytes: group.gzipBytes + gzipBytes,
        chunkCount: group.chunkCount + 1,
        chunks: [...group.chunks, chunkPath],
      });
    }
  }
  return [...byName.values()].sort(
    (a, b) => b.gzipBytes - a.gzipBytes || a.name.localeCompare(b.name, "en"),
  );
}

/**
 * Parse and validate the committed per-chunk baseline. Fails closed: a
 * malformed file must abort the guard instead of silently allowing anything.
 * @param {string | object} json
 * @returns {{ chunks: Map<string, number>, defaultAllowanceBytes: number, growthToleranceBytes: number }}
 */
export function parseBootBaseline(json) {
  const value = typeof json === "string" ? JSON.parse(json) : json;
  assert.ok(
    value !== null && typeof value === "object" && !Array.isArray(value),
    "boot baseline must be a JSON object",
  );
  const defaultAllowanceBytes =
    value.defaultAllowanceBytes ?? BOOT_BASELINE_DEFAULT_ALLOWANCE_BYTES;
  const growthToleranceBytes = value.growthToleranceBytes ?? BOOT_BASELINE_GROWTH_TOLERANCE_BYTES;
  assert.ok(
    Number.isInteger(defaultAllowanceBytes) && defaultAllowanceBytes >= 0,
    "boot baseline defaultAllowanceBytes must be a non-negative integer",
  );
  assert.ok(
    Number.isInteger(growthToleranceBytes) && growthToleranceBytes >= 0,
    "boot baseline growthToleranceBytes must be a non-negative integer",
  );
  assert.ok(
    value.chunks !== null && typeof value.chunks === "object" && !Array.isArray(value.chunks),
    "boot baseline must have a chunks object",
  );
  const chunks = new Map();
  for (const [name, bytes] of Object.entries(value.chunks)) {
    assert.ok(name.trim().length > 0, "boot baseline chunk names must not be empty");
    assert.ok(
      Number.isInteger(bytes) && bytes >= 0,
      `boot baseline chunk ${name} must be a non-negative integer`,
    );
    chunks.set(name, bytes);
  }
  return { chunks, defaultAllowanceBytes, growthToleranceBytes };
}

/**
 * Serialize a baseline. Chunks are sorted by name so a regenerated file only
 * changes where a value actually changed.
 * @param {Map<string, number> | { name: string, gzipBytes: number }[]} chunks
 * @param {{ defaultAllowanceBytes?: number, growthToleranceBytes?: number, note?: string }} [options]
 * @returns {string}
 */
export function serializeBootBaseline(chunks, options = {}) {
  const entries = (chunks instanceof Map ? [...chunks] : chunks.map((c) => [c.name, c.gzipBytes]))
    .map(([name, bytes]) => {
      assert.ok(
        Number.isInteger(bytes) && bytes >= 0,
        `baseline value for ${name} must be a non-negative integer`,
      );
      return [name, bytes];
    })
    .sort(([a], [b]) => a.localeCompare(b, "en"));
  const payload = {
    _note: options.note ?? BOOT_BASELINE_NOTE,
    chunks: Object.fromEntries(entries),
    defaultAllowanceBytes: options.defaultAllowanceBytes ?? BOOT_BASELINE_DEFAULT_ALLOWANCE_BYTES,
    growthToleranceBytes: options.growthToleranceBytes ?? BOOT_BASELINE_GROWTH_TOLERANCE_BYTES,
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

/**
 * Apply the per-chunk ceilings. Independent of the total budget: a chunk can
 * blow its own ceiling while the closure stays under BOOT_GZIP_BUDGET_BYTES,
 * which is exactly the regression the baseline exists to catch.
 * @param {{ name: string, gzipBytes: number, chunkCount: number }[]} measurements
 * @param {{ chunks: Map<string, number>, defaultAllowanceBytes: number, growthToleranceBytes: number }} baseline
 * @returns {{ pass: boolean, results: object[] }}
 */
export function evaluateChunkBudgets(measurements, baseline) {
  const results = measurements.map((measurement) => {
    const { name, gzipBytes } = measurement;
    if (!baseline.chunks.has(name)) {
      const pass = gzipBytes <= baseline.defaultAllowanceBytes;
      return {
        ...measurement,
        baselineBytes: null,
        limitBytes: baseline.defaultAllowanceBytes,
        deltaBytes: null,
        pass,
        status: pass ? "new" : "undeclared",
      };
    }
    const baselineBytes = baseline.chunks.get(name);
    const limitBytes = baselineBytes + baseline.growthToleranceBytes;
    const deltaBytes = gzipBytes - baselineBytes;
    const pass = gzipBytes <= limitBytes;
    return {
      ...measurement,
      baselineBytes,
      limitBytes,
      deltaBytes,
      pass,
      status: pass ? (deltaBytes > 0 ? "grown" : "ok") : "over",
    };
  });
  return { results, pass: results.every((result) => result.pass) };
}

/**
 * CLI flags. `--budget=<bytes>` is a verification override; CI uses the
 * default. `--write-baseline` is a regeneration tool and must be asked for
 * explicitly — there is no implicit write path.
 * @param {string[]} argv
 * @param {number} [defaultBudget]
 * @returns {{ budget: number, writeBaseline: boolean }}
 */
export function parseCliArgs(argv, defaultBudget = BOOT_GZIP_BUDGET_BYTES) {
  let budget = defaultBudget;
  let writeBaseline = false;
  for (const arg of argv) {
    if (arg === "--write-baseline") {
      writeBaseline = true;
      continue;
    }
    const match = /^--budget=(\d+)$/.exec(arg);
    assert.ok(match, `unknown argument ${arg}; expected --budget=<bytes> or --write-baseline`);
    budget = Number(match[1]);
  }
  return { budget, writeBaseline };
}

/** Budget-only view of the CLI flags, kept for callers that ignore the baseline tools. */
export function parseBudgetArgs(argv, defaultBudget = BOOT_GZIP_BUDGET_BYTES) {
  return parseCliArgs(argv, defaultBudget).budget;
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

const formatBytes = (bytes) => bytes.toLocaleString("en-US");

/** Right-align a cell to `width`, leaving already-formatted numbers intact. */
const padStart = (text, width) => text.padStart(width, " ");
const padEnd = (text, width) => text.padEnd(width, " ");

/**
 * Per-chunk table: stable name, baseline, current, delta, status. Printed by
 * the CLI (not returned) so tests can assert on captured output.
 * @param {object[]} results from evaluateChunkBudgets
 * @param {(line: string) => void} log
 */
export function printChunkTable(results, log = console.log) {
  const rows = results.map((result) => ({
    name: result.chunkCount > 1 ? `${result.name} ×${result.chunkCount}` : result.name,
    baseline: result.baselineBytes === null ? "—" : formatBytes(result.baselineBytes),
    current: formatBytes(result.gzipBytes),
    delta:
      result.deltaBytes === null
        ? "—"
        : result.deltaBytes > 0
          ? `+${formatBytes(result.deltaBytes)}`
          : formatBytes(result.deltaBytes),
    status: result.pass ? result.status : result.status.toUpperCase(),
  }));
  const header = {
    name: "chunk",
    baseline: "baseline",
    current: "current",
    delta: "delta",
    status: "status",
  };
  const width = (key) => Math.max(header[key].length, ...rows.map((row) => row[key].length), 0);

  log(
    `${padEnd(header.name, width("name"))}  ${padStart(header.baseline, width("baseline"))}  ` +
      `${padStart(header.current, width("current"))}  ${padStart(header.delta, width("delta"))}  ${header.status}`,
  );
  log(
    `${"-".repeat(width("name"))}  ${"-".repeat(width("baseline"))}  ` +
      `${"-".repeat(width("current"))}  ${"-".repeat(width("delta"))}  ${"-".repeat(header.status.length)}`,
  );
  for (const row of rows)
    log(
      `${padEnd(row.name, width("name"))}  ${padStart(row.baseline, width("baseline"))}  ` +
        `${padStart(row.current, width("current"))}  ${padStart(row.delta, width("delta"))}  ${row.status}`,
    );
}

/** Explain every per-chunk failure in terms a PR author can act on. */
function reportChunkFailures(chunkDecision, baseline, stderr) {
  for (const result of chunkDecision.results.filter((entry) => !entry.pass)) {
    if (result.baselineBytes === null) {
      stderr(
        `Undeclared boot chunk ${result.name}: ${formatBytes(result.gzipBytes)} B gzip exceeds the ` +
          `${formatBytes(baseline.defaultAllowanceBytes)} B allowance for a chunk with no baseline entry.`,
      );
    } else {
      stderr(
        `Boot chunk ${result.name} is ${formatBytes(result.gzipBytes - result.limitBytes)} B over its ` +
          `${formatBytes(result.limitBytes)} B ceiling (baseline ${formatBytes(result.baselineBytes)} B + ` +
          `${formatBytes(baseline.growthToleranceBytes)} B tolerance).`,
      );
    }
  }
  stderr(
    "Per-chunk boot budget exceeded. Reducing imports/code-splitting is the fix; a new or grown " +
      `pre-paint chunk is a documented PR decision (justify it, then edit ${BOOT_BASELINE_RELATIVE_PATH} ` +
      "with `node scripts/check-boot-budget.mjs --write-baseline`).",
  );
}

/**
 * @param {string[]} [argv]
 * @param {{ repoRoot?: string, env?: Record<string, string | undefined>, log?: Function, warn?: Function }} [overrides]
 *   `repoRoot`/`env` are injected by tests so no dist and no CI environment are needed.
 */
export function main(argv = process.argv.slice(2), overrides = {}) {
  const {
    repoRoot = REPO_ROOT,
    env = process.env,
    log = console.log,
    warn = console.error,
  } = overrides;
  const { budget, writeBaseline } = parseCliArgs(argv);
  const distDir = path.join(repoRoot, "dist");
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
  // gzip each boot chunk once; the total and the per-chunk table share the map.
  const gzipBytesByChunk = new Map(
    [...new Set(closure)].map((chunk) => {
      const bytes = builtChunks.get(chunk);
      assert.ok(bytes !== undefined, `cannot size boot chunk ${chunk}: not in the build output`);
      return [chunk, gzipSync(bytes, { level: 9 }).length];
    }),
  );
  const summary = summarizeBootClosure(closure, builtChunks, (bytes, chunk) =>
    gzipBytesByChunk.get(chunk),
  );
  const measurements = measureChunkClosure(closure, gzipBytesByChunk);

  log(
    `Boot closure: ${summary.chunkCount} chunks, ${formatBytes(summary.rawBytes)} B raw, ${formatBytes(summary.gzipBytes)} B gzip`,
  );

  if (writeBaseline) {
    assert.ok(
      !env.CI,
      "--write-baseline must not run in CI; regenerate scripts/boot-budget-baseline.json locally " +
        "and commit it with the PR that justifies the change",
    );
    const baselinePath = path.join(repoRoot, BOOT_BASELINE_RELATIVE_PATH);
    writeFileSync(baselinePath, serializeBootBaseline(measurements), "utf8");
    log(
      `Baseline written: ${measurements.length} stable names -> ${BOOT_BASELINE_RELATIVE_PATH} ` +
        `(defaultAllowanceBytes ${formatBytes(BOOT_BASELINE_DEFAULT_ALLOWANCE_BYTES)}, ` +
        `growthToleranceBytes ${formatBytes(BOOT_BASELINE_GROWTH_TOLERANCE_BYTES)})`,
    );
    return { summary, measurements, written: baselinePath, pass: true };
  }

  const baselinePath = path.join(repoRoot, BOOT_BASELINE_RELATIVE_PATH);
  assert.ok(
    existsSync(baselinePath),
    `${BOOT_BASELINE_RELATIVE_PATH} is missing — regenerate it with ` +
      "`node scripts/check-boot-budget.mjs --write-baseline`",
  );
  const baseline = parseBootBaseline(readFileSync(baselinePath, "utf8"));
  const decision = evaluateBootBudget(summary.gzipBytes, budget);
  const chunkDecision = evaluateChunkBudgets(measurements, baseline);

  log(
    `Budget: ${formatBytes(budget)} B gzip — ${decision.pass ? "PASS" : "FAIL"}` +
      (decision.pass
        ? ` (${formatBytes(decision.headroomBytes)} B headroom)`
        : ` (over by ${formatBytes(decision.overByBytes)} B)`),
  );
  printChunkTable(chunkDecision.results, log);

  if (!decision.pass) {
    warn(
      "Boot closure exceeds its gzip budget. Reducing imports/code-splitting is the fix; " +
        "raising the budget is a documented PR decision (edit BOOT_GZIP_BUDGET_BYTES).",
    );
    process.exitCode = 1;
  }
  if (!chunkDecision.pass) {
    reportChunkFailures(chunkDecision, baseline, warn);
    process.exitCode = 1;
  }
  return {
    summary,
    measurements,
    chunkResults: chunkDecision.results,
    pass: decision.pass && chunkDecision.pass,
  };
}

// Running under `node --test` imports this file; do not measure a build there.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
