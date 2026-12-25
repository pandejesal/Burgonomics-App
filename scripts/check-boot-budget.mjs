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
 *   2. every individual chunk group against its entry in
 *      scripts/boot-budget-baseline.json (a `{ gzipBytes, chunkCount }` entry)
 *      plus a proportional growth tolerance, which is what catches one
 *      oversized chunk hidden by whatever headroom the total still has (the
 *      current margin is far too small to notice a new chunk on its own). A
 *      group whose chunk count changed fails even when the summed bytes did
 *      not.
 *
 * Exit codes match the partner guard: 0 within budget, 1 over budget, 2 the
 * build output or baseline is unusable (missing, malformed, or stale shape).
 *
 * WHICH BUILD IS MEASURED
 * -----------------------
 * `--dist=<dir>` selects the output directory; the default is `dist`, the
 * artifact `npm run build` (vite.config.ts) emits for CI. Production hosting
 * does NOT publish `dist`: the parent Burgonomics workspace's firebase.json
 * publishes `burgonomics-foundation-core/dist/mobile` (vite.mobile.config.ts,
 * `npm run build:mobile`), so CI also runs this guard with
 * `--dist=dist/mobile` on the mobile staging build. Both configs emit the same
 * boot closure — 46 chunks over the same 43 stable names today — so one
 * committed baseline and one total budget cover both. The committed baseline
 * lists 43 stable names whose chunkCount values sum to 46 chunks (index.esm
 * appears as 3 chunks), including `pricingEngine` (1,333 B in the committed
 * baseline) and the Wave 22 group `orderStatusEngine` (1,142 B in the committed
 * baseline), both admitted by `defaultAllowanceBytes` when new and now explicit
 * baseline entries, refreshed with the documented Wave 32 build measurement.
 *
 * The totals below are PROVENANCE, re-measured on every run by this script:
 * 1,453,485 B raw / 457,585 B gzip in `dist` and 457,611 B gzip in `dist/mobile`
 * (staging-mode builds after the 2026-12-25 audit fixes, checked 2026-12-25).
 * The `dist` total is exactly the sum of scripts/boot-budget-baseline.json,
 * because that file was regenerated from this same build with
 * `--write-baseline` (43 stable names, 46 chunks, 457,585 B); the `dist/mobile`
 * total measured 457,611 B in this build (26 B larger). That equality is a
 * snapshot, not a coupling: the gate
 * compares each group against its own ceiling plus tolerance, so a rebuild that
 * shrinks or grows a group by a few hundred bytes neither rewrites the baseline
 * nor invalidates this comment.
 *
 * The earlier comment here called chunking "mode-independent"; that was an
 * untested claim. What is actually enforced is the STAGING-mode build of both
 * configs. A production-mode build inlines live credentials (release-config
 * guard) and cannot run in CI or on a developer machine without them, so no
 * byte count below is claimed for it.
 *
 * Usage:
 *   npm run build -- --mode staging          # CI web artifact -> dist/
 *   node scripts/check-boot-budget.mjs
 *   npm run build:mobile:staging             # shipped artifact -> dist/mobile/
 *   node scripts/check-boot-budget.mjs --dist=dist/mobile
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
 * GZIP bytes budget for the web boot closure, measured on 2026-12-25 from the
 * latest successful staging-mode builds (`npm run build -- --mode staging` and
 * `npm run build:mobile:staging`, no env block, no credentials) after the
 * Wave 33 customer-app audit-fix changes:
 *
 *   46 chunks, 1,453,485 B raw / 457,585 B gzip  in `dist`        (CI web build)
 *   46 chunks, 1,453,485 B raw / 457,611 B gzip  in `dist/mobile` (shipped build)
 *
 * `dist/mobile` is what production hosting publishes (the parent Burgonomics
 * workspace's firebase.json, hosting target `burgonomics-app`); `dist` exists
 * for the CI compile/lint/gate build. The two Vite configs emit the same chunk
 * groups and differ in the substituted `import.meta.env.IS_CAPACITOR_BUILD`
 * value, which folds to the same-width `!1` / `!0` in minified code; the
 * measured raw totals were equal in this build (1,458,386 B raw), while gzip
 * measured 458,610 B in `dist` and 458,609 B in `dist/mobile`. One budget
 * covers both. It does NOT cover a production-mode
 * build: that build
 * embeds live credentials and cannot run in CI, so no byte count is claimed for
 * it (the staging build is what this guard gates).
 *
 * The two byte counts are provenance, not a pin: they move by tens of bytes as
 * unrelated reviewed changes land, and every CI run re-measures both artifacts.
 * The `dist` total equals the sum of scripts/boot-budget-baseline.json (the
 * baseline was regenerated from this build: 43 stable names / 46 chunks), and
 * `dist/mobile` measured 457,611 B in this build. The gate still compares each group against
 * its own ceiling plus tolerance, so a few-hundred-byte rebuild neither rewrites
 * the baseline nor invalidates this note.
 *
 * The customer entry momentarily awaits `import("./boot")` before first
 * render (src/mobile-entry.tsx), so that dynamic import and its static closure
 * are measured here; router-lazy route chunks are not.
 *
 * Measured value: the Wave 32 measurements (458,610 B dist / 458,609 B mobile,
 * 43 chunks) changed by -1,025 B dist / -998 B mobile after the Wave 33
 * customer-app audit-fix changes (now 457,585 B dist / 457,611 B mobile; 46 chunks),
 * leaving 4,415 B / 4,389 B of headroom under the calibrated 462,000 B ceiling
 * (Wave 16 set 459,000 B for the mandatory delivery-handover OTP cache
 * sanitization, W16-R1-F01; the ninth-wave calibration above raised it for the
 * payment work); it remains a strict budget with no additional policy headroom
 * granted.
 * 2026-12-23 (later same day): the identity-pin refusal in the checkout
 * transports, the owner-attributed cart leaf for account erasure, and the
 * support/offline honesty fixes raised the closure to 460,560 B gzip on the CI
 * runner (43 chunks) and 461,623 B in a local staging build - a known
 * build-to-build spread. The ceiling moves to 462,000 B (production-mode stays
 * 470,000) - a documented calibration for that measured growth, not new policy
 * headroom.
 */
export const BOOT_GZIP_BUDGET_BYTES = 462_000;

/**
 * Production-mode ceiling for the SAME boot closure.
 *
 * Release and hosting lanes gate a PRODUCTION-mode bundle (the live env
 * literals are inlined instead of staging fallbacks). Measured 2026-12-22 on a
 * production-shaped `npm run build:mobile` (documented production API URL and
 * realistic VITE_* values): 43 chunks, 459,277 B gzip - 408 B above the
 * staging-mode measurement in the same run. Exact owner secret values are not
 * available here, so this ceiling keeps deliberate headroom over the measured
 * shape (470,000 B) while the staging baseline above stays calibrated for CI's
 * staging-mode artifacts. Use `--profile=production` (release lanes) to select
 * it; the default stays the staging budget.
 */
export const BOOT_GZIP_BUDGET_BYTES_PRODUCTION = 470_000;

/** Default output directory, relative to the repository root (`npm run build`). */
export const BOOT_DEFAULT_DIST_RELATIVE_PATH = "dist";

/**
 * Per-chunk ceilings refreshed from the 2026-12-25 build:
 * scripts/boot-budget-baseline.json lists 43 stable names whose chunkCount
 * values sum to 46 chunks (index.esm appears as 3 chunks), including
 * `pricingEngine` (1,333 B) and `orderStatusEngine` (1,142 B): both were admitted
 * by `defaultAllowanceBytes` when new and are now explicit baseline entries, so
 * their effective tolerance is the 1,024 B floor, not the default allowance. The
 * refresh recorded the reviewed Wave 33 customer-app deltas
 * (notificationsService -19372, fileRoute -2, triangle-alert -2, BrandMascot -1,
 * Spinner -1, outletConfigService -1, pricingEngine -1, useNavigate -1,
 * utils +1, firebase +2, useAuthGuard +2, logger +33, orderStatusEngine +59,
 * index +60, OfferRepository +62, menuService +68, ordersStore +79,
 * httpClient +82, storeStore +160, CartRepository +438, scopedPersistence +525,
 * notificationsStore +807, authStore +869, secureStorage +920, AppShell +1102,
 * boot +1354, androidBackButton +1960, dist +9773) and the other
 * current-build ceilings; it was written
 * once with `--write-baseline`, never per run. The `notificationsService` group
 * left the boot closure (the auth store imports it lazily now), so its baseline
 * entry departed: the group is listed above only to account for the movement,
 * and it is no longer a ceiling. The total is re-measured every
 * CI run while
 * the per-chunk ceilings remain committed policy that only a PR may raise. A
 * chunk with no baseline entry is only allowed under `defaultAllowanceBytes`; a
 * listed chunk may grow by at most `growthToleranceBytes` before the guard
 * fails.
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
  "(vendor-react-CuAnhsFw.js -> vendor-react). Each entry records the summed gzipBytes of every chunk " +
  "sharing that stable name and chunkCount, the number of chunks that sum covers; a group whose current " +
  "member count differs from chunkCount fails as membership-changed even when the summed bytes match. " +
  "A listed group may grow by min(growthToleranceBytes, max(1024, ceil(baseline * 10%))) over its value " +
  "here even while the total budget has headroom; a group that is not listed may appear only if it is " +
  "<= defaultAllowanceBytes gzip. Raising a value, adding a chunk, or changing a group's membership " +
  "needs a PR justification: explain the pre-paint cost in the PR, then regenerate with " +
  "`node scripts/check-boot-budget.mjs --write-baseline` (never run by CI).";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Plain, locale-independent string comparator. Baseline ordering must not move
 * between machines (localeCompare collates differently under some locales), so
 * every sort of chunk names uses this.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
export function compareChunkNames(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Effective per-chunk growth allowance. A flat tolerance is absurd on a 164 B
 * chunk (8,192 B is ~5000% growth) and too thin on a large one, so the
 * allowance is proportional — 10% of the baseline — with a 1,024 B floor so
 * measurement jitter does not fail an unchanged tiny chunk, capped at
 * growthToleranceBytes so a large chunk cannot wander far.
 * @param {number} baselineBytes
 * @param {number} growthToleranceBytes
 * @returns {number}
 */
export function effectiveToleranceBytes(baselineBytes, growthToleranceBytes) {
  assert.ok(
    Number.isInteger(baselineBytes) && baselineBytes >= 0,
    "baseline bytes must be a non-negative integer",
  );
  assert.ok(
    Number.isInteger(growthToleranceBytes) && growthToleranceBytes >= 0,
    "growth tolerance must be a non-negative integer",
  );
  const proportional = Math.max(1_024, Math.ceil(baselineBytes / 10));
  return Math.min(growthToleranceBytes, proportional);
}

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
    (a, b) => b.gzipBytes - a.gzipBytes || compareChunkNames(a.name, b.name),
  );
}

/**
 * Parse and validate the committed per-chunk baseline. Fails closed: a
 * malformed file must abort the guard instead of silently allowing anything.
 *
 * Each entry is `{ gzipBytes, chunkCount }`. A bare number is a legacy entry
 * that cannot describe group membership; it fails closed with a message that
 * names the regeneration command rather than being guessed at.
 * @param {string | object} json
 * @returns {{ chunks: Map<string, { gzipBytes: number, chunkCount: number }>, defaultAllowanceBytes: number, growthToleranceBytes: number }}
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
  for (const [name, entry] of Object.entries(value.chunks)) {
    assert.ok(name.trim().length > 0, "boot baseline chunk names must not be empty");
    assert.ok(
      entry !== null && typeof entry === "object" && !Array.isArray(entry),
      `boot baseline chunk ${name} must be { "gzipBytes": N, "chunkCount": M }; a bare number ` +
        "cannot express group membership — regenerate with `node scripts/check-boot-budget.mjs --write-baseline`",
    );
    const gzipBytes = entry.gzipBytes;
    const chunkCount = entry.chunkCount;
    assert.ok(
      Number.isInteger(gzipBytes) && gzipBytes >= 0,
      `boot baseline chunk ${name} gzipBytes must be a non-negative integer`,
    );
    assert.ok(
      Number.isInteger(chunkCount) && chunkCount >= 1,
      `boot baseline chunk ${name} chunkCount must be a positive integer`,
    );
    chunks.set(name, { gzipBytes, chunkCount });
  }
  return { chunks, defaultAllowanceBytes, growthToleranceBytes };
}

/**
 * Serialize a baseline from measurement rows. Names are sorted so a
 * regenerated file only changes where a value actually changed.
 * @param {{ name: string, gzipBytes: number, chunkCount: number }[]} measurements
 * @param {{ defaultAllowanceBytes?: number, growthToleranceBytes?: number, note?: string }} [options]
 * @returns {string}
 */
export function serializeBootBaseline(measurements, options = {}) {
  const entries = [...measurements]
    .map(({ name, gzipBytes, chunkCount }) => {
      assert.equal(typeof name, "string", "baseline chunk name must be text");
      assert.ok(
        Number.isInteger(gzipBytes) && gzipBytes >= 0,
        `baseline gzipBytes for ${name} must be a non-negative integer`,
      );
      assert.ok(
        Number.isInteger(chunkCount) && chunkCount >= 1,
        `baseline chunkCount for ${name} must be a positive integer`,
      );
      return [name, { gzipBytes, chunkCount }];
    })
    .sort(([a], [b]) => compareChunkNames(a, b));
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
 *
 * A group's summed gzip is only comparable across builds that have the same
 * members, so a chunkCount mismatch fails as `membership-changed` before the
 * size comparison — one 150 B chunk must not pass a 150 B baseline that was
 * measured from two chunks.
 * @param {{ name: string, gzipBytes: number, chunkCount: number }[]} measurements
 * @param {{ chunks: Map<string, { gzipBytes: number, chunkCount: number }>, defaultAllowanceBytes: number, growthToleranceBytes: number }} baseline
 * @returns {{ pass: boolean, results: object[] }}
 */
export function evaluateChunkBudgets(measurements, baseline) {
  const results = measurements.map((measurement) => {
    const { name, gzipBytes, chunkCount } = measurement;
    const baselineEntry = baseline.chunks.get(name);
    if (baselineEntry === undefined) {
      const pass = gzipBytes <= baseline.defaultAllowanceBytes;
      return {
        ...measurement,
        baselineBytes: null,
        baselineChunkCount: null,
        toleranceBytes: baseline.defaultAllowanceBytes,
        limitBytes: baseline.defaultAllowanceBytes,
        deltaBytes: null,
        pass,
        status: pass ? "new" : "undeclared",
      };
    }
    const baselineBytes = baselineEntry.gzipBytes;
    const baselineChunkCount = baselineEntry.chunkCount;
    const toleranceBytes = effectiveToleranceBytes(baselineBytes, baseline.growthToleranceBytes);
    const limitBytes = baselineBytes + toleranceBytes;
    const deltaBytes = gzipBytes - baselineBytes;
    if (chunkCount !== baselineChunkCount) {
      return {
        ...measurement,
        baselineBytes,
        baselineChunkCount,
        toleranceBytes,
        limitBytes,
        deltaBytes,
        pass: false,
        status: "membership-changed",
      };
    }
    const pass = gzipBytes <= limitBytes;
    return {
      ...measurement,
      baselineBytes,
      baselineChunkCount,
      toleranceBytes,
      limitBytes,
      deltaBytes,
      pass,
      status: pass ? (deltaBytes > 0 ? "grown" : "ok") : "over",
    };
  });
  return { results, pass: results.every((result) => result.pass) };
}

/**
 * Validate a `--dist=<dir>` value: repo-relative, no drive letter/absolute
 * path, no `..` segment. The CLI never measures outside the repository.
 * @param {string} value
 * @returns {string}
 */
export function normalizeDistOption(value) {
  assert.equal(typeof value, "string", "--dist=<dir> requires a directory path");
  const normalized = value.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  assert.ok(normalized.length > 0, "--dist=<dir> requires a non-empty directory path");
  assert.ok(
    !path.posix.isAbsolute(normalized) && !/^[A-Za-z]:/.test(normalized),
    `--dist must be a path relative to the repository root, got ${value}`,
  );
  for (const segment of normalized.split("/")) {
    assert.ok(
      segment !== ".." && segment !== "",
      `--dist must not escape the repository root, got ${value}`,
    );
  }
  return normalized;
}

/**
 * CLI flags. `--budget=<bytes>` is a verification override; CI uses the
 * default. `--dist=<dir>` selects the measured build output (default `dist`).
 * `--write-baseline` is a regeneration tool and must be asked for explicitly —
 * there is no implicit write path.
 * @param {string[]} argv
 * @param {number} [defaultBudget]
 * @returns {{ budget: number, writeBaseline: boolean, dist: string }}
 */
export function parseCliArgs(argv, defaultBudget = BOOT_GZIP_BUDGET_BYTES) {
  let explicitBudget = null;
  let profile = "staging";
  let writeBaseline = false;
  let dist = BOOT_DEFAULT_DIST_RELATIVE_PATH;
  for (const arg of argv) {
    if (arg === "--write-baseline") {
      writeBaseline = true;
      continue;
    }
    const profileMatch = /^--profile=(staging|production)$/.exec(arg);
    if (profileMatch) {
      profile = profileMatch[1];
      continue;
    }
    const budgetMatch = /^--budget=(\d+)$/.exec(arg);
    if (budgetMatch) {
      explicitBudget = Number(budgetMatch[1]);
      continue;
    }
    const distMatch = /^--dist=(.*)$/.exec(arg);
    if (distMatch) {
      dist = normalizeDistOption(distMatch[1]);
      continue;
    }
    assert.fail(
      `unknown argument ${arg}; expected --budget=<bytes>, --dist=<dir>, --profile=staging|production or --write-baseline`,
    );
  }
  assert.ok(
    !(writeBaseline && profile === "production"),
    "--write-baseline regenerates the staging-mode per-chunk baseline; profile=production cannot write it",
  );
  const budget =
    explicitBudget ??
    (profile === "production" ? BOOT_GZIP_BUDGET_BYTES_PRODUCTION : defaultBudget);
  return { budget, writeBaseline, dist };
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
 * Per-chunk table: stable name, baseline, current, delta, effective tolerance,
 * status. Printed by the CLI (not returned) so tests can assert on captured
 * output. `tolerance` is the per-chunk allowance actually applied, so a reader
 * can see why a small chunk failed at +2 kB.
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
    tolerance: formatBytes(result.toleranceBytes),
    status: result.pass ? result.status : result.status.toUpperCase(),
  }));
  const header = {
    name: "chunk",
    baseline: "baseline",
    current: "current",
    delta: "delta",
    tolerance: "tolerance",
    status: "status",
  };
  const width = (key) => Math.max(header[key].length, ...rows.map((row) => row[key].length), 0);

  log(
    `${padEnd(header.name, width("name"))}  ${padStart(header.baseline, width("baseline"))}  ` +
      `${padStart(header.current, width("current"))}  ${padStart(header.delta, width("delta"))}  ` +
      `${padStart(header.tolerance, width("tolerance"))}  ${header.status}`,
  );
  log(
    `${"-".repeat(width("name"))}  ${"-".repeat(width("baseline"))}  ` +
      `${"-".repeat(width("current"))}  ${"-".repeat(width("delta"))}  ` +
      `${"-".repeat(width("tolerance"))}  ${"-".repeat(header.status.length)}`,
  );
  for (const row of rows)
    log(
      `${padEnd(row.name, width("name"))}  ${padStart(row.baseline, width("baseline"))}  ` +
        `${padStart(row.current, width("current"))}  ${padStart(row.delta, width("delta"))}  ` +
        `${padStart(row.tolerance, width("tolerance"))}  ${row.status}`,
    );
}

/** Explain every per-chunk failure in terms a PR author can act on. */
function reportChunkFailures(chunkDecision, baseline, stderr) {
  for (const result of chunkDecision.results.filter((entry) => !entry.pass)) {
    if (result.status === "membership-changed") {
      stderr(
        `Boot chunk group ${result.name} changed membership: the baseline summed ` +
          `${formatBytes(result.baselineBytes)} B gzip over ${result.baselineChunkCount} chunk(s), ` +
          `the current build has ${result.chunkCount} chunk(s) summing ${formatBytes(result.gzipBytes)} B. ` +
          "Equal or lower bytes over a different set of chunks is not the same code path; if the split " +
          `is intended, justify it and regenerate ${BOOT_BASELINE_RELATIVE_PATH} with ` +
          "`node scripts/check-boot-budget.mjs --write-baseline`.",
      );
    } else if (result.baselineBytes === null) {
      stderr(
        `Undeclared boot chunk ${result.name}: ${formatBytes(result.gzipBytes)} B gzip exceeds the ` +
          `${formatBytes(baseline.defaultAllowanceBytes)} B allowance for a chunk with no baseline entry.`,
      );
    } else {
      stderr(
        `Boot chunk ${result.name} is ${formatBytes(result.gzipBytes - result.limitBytes)} B over its ` +
          `${formatBytes(result.limitBytes)} B ceiling (baseline ${formatBytes(result.baselineBytes)} B + ` +
          `${formatBytes(result.toleranceBytes)} B effective tolerance).`,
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
 * Previously committed per-chunk bytes for the write-time diff. Accepts the
 * legacy `{ name: bytes }` shape so the migration to `{ gzipBytes, chunkCount }`
 * does not hide what the regeneration changed. Unreadable files are ignored
 * here — the strict parser still gates evaluation later.
 * @param {string} baselinePath absolute path to the committed baseline
 * @returns {Map<string, number>}
 */
function readPreviousBaselineBytes(baselinePath) {
  if (!existsSync(baselinePath)) return new Map();
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(baselinePath, "utf8"));
  } catch {
    return new Map();
  }
  const chunks = parsed?.chunks;
  if (chunks === null || typeof chunks !== "object" || Array.isArray(chunks)) return new Map();
  const previous = new Map();
  for (const [name, entry] of Object.entries(chunks)) {
    const gzipBytes = entry !== null && typeof entry === "object" ? entry.gzipBytes : entry;
    if (Number.isInteger(gzipBytes) && gzipBytes >= 0) previous.set(name, gzipBytes);
  }
  return previous;
}

/**
 * Report what a `--write-baseline` regeneration is raising. A blind rewrite
 * would let a ceiling bump land with no trace in the transcript, so every
 * increase is printed as `name: old -> new (+delta)`, with a count and the
 * names that left the closure. Sorted with a plain comparator so output is
 * stable across locales.
 * @param {{ name: string, gzipBytes: number }[]} measurements
 * @param {Map<string, number>} previous
 * @param {(line: string) => void} log
 */
export function reportBaselineWriteDiff(measurements, previous, log = console.log) {
  const current = new Map(measurements.map(({ name, gzipBytes }) => [name, gzipBytes]));
  const increased = measurements
    .filter(({ name, gzipBytes }) => previous.has(name) && gzipBytes > previous.get(name))
    .map(({ name }) => name)
    .sort(compareChunkNames);
  for (const name of increased) {
    const oldBytes = previous.get(name);
    const newBytes = current.get(name);
    log(
      `${name}: ${formatBytes(oldBytes)} -> ${formatBytes(newBytes)} (+${formatBytes(newBytes - oldBytes)})`,
    );
  }
  log(`Baseline increases: ${increased.length}`);
  const disappeared = [...previous.keys()]
    .filter((name) => !current.has(name))
    .sort(compareChunkNames);
  if (disappeared.length > 0) log(`Chunks no longer in the closure: ${disappeared.join(", ")}`);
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
  const { budget, writeBaseline, dist } = parseCliArgs(argv);
  const rootDir = path.resolve(repoRoot);
  const distDir = path.resolve(rootDir, dist);
  assert.ok(
    distDir === rootDir || distDir.startsWith(rootDir + path.sep),
    `--dist=${dist} resolves outside the repository root`,
  );
  assert.ok(
    existsSync(distDir) &&
      readdirSync(distDir, { withFileTypes: true }).some((entry) => entry.name === "index.html"),
    `${dist}/index.html is missing — build the artifact first: ` +
      "`npm run build -- --mode staging` for dist/, " +
      "`npm run build:mobile:staging` for dist/mobile/",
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
    `Boot closure (${dist}): ${summary.chunkCount} chunks, ${formatBytes(summary.rawBytes)} B raw, ${formatBytes(summary.gzipBytes)} B gzip`,
  );

  if (writeBaseline) {
    assert.ok(
      !env.CI,
      "--write-baseline must not run in CI; regenerate scripts/boot-budget-baseline.json locally " +
        "and commit it with the PR that justifies the change",
    );
    // One baseline covers both configs only while it is the canonical `dist`
    // measurement; rewriting it from `dist/mobile` would silently drop or
    // re-scale groups the `dist` guard still checks.
    assert.equal(
      dist,
      BOOT_DEFAULT_DIST_RELATIVE_PATH,
      "--write-baseline regenerates the canonical baseline from dist/; it refuses --dist. " +
        "Check the shipped build with --dist=dist/mobile, but regenerate from dist/",
    );
    const baselinePath = path.join(repoRoot, BOOT_BASELINE_RELATIVE_PATH);
    // Diff against the committed file before overwriting it: a blind rewrite
    // hides a raised ceiling from the person doing the regeneration.
    reportBaselineWriteDiff(measurements, readPreviousBaselineBytes(baselinePath), log);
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
const invokedDirectly =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

/**
 * CLI entrypoint wrapper: turn a thrown assertion (missing dist, unreadable
 * baseline, malformed JSON) into the partner script's contract — one `ERROR:`
 * line and exit code 2, no stack trace. The check itself never "passes" on a
 * broken baseline, and a broken baseline is not an over-budget failure (1), so
 * CI can tell "the thing is too big" from "the guard could not run".
 * @param {string[]} [argv]
 * @param {{ repoRoot?: string, env?: Record<string, string | undefined>, log?: Function, warn?: Function }} [overrides]
 */
export function runCli(argv = process.argv.slice(2), overrides = {}) {
  try {
    return main(argv, overrides);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    (overrides.warn ?? console.error)(`ERROR: ${message}`);
    process.exitCode = 2;
    return undefined;
  }
}

if (invokedDirectly) runCli();
