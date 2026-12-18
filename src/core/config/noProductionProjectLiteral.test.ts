// @vitest-environment node
/**
 * Regression guard for the "silent real backend" class.
 *
 * Several services (payments, notifications, profile, support, offers,
 * checkout fees) used to end their base-URL resolution with a real Firebase
 * project id (the shared staging project; production was one copy-paste
 * away). A build that configured nothing therefore talked to a real backend
 * from a laptop. Each fallback is gone and now fails closed through
 * `FunctionsBaseNotConfiguredError`.
 *
 * This test is the tripwire: no non-test source file may name a real project
 * again. It scans `src/` rather than a fixed file list so a NEW service that
 * reintroduces a literal fails here, not in production.
 *
 * Test files are excluded on purpose: they legitimately reference the ids when
 * asserting that they are absent from a resolved base (see
 * `functionsBase.test.ts`). `functionsBase.ts` itself carries no literal — its
 * prose was rewritten intentionally — so there is no production-file exemption.
 */
import { readFileSync, readdirSync } from "node:fs";
import { extname, join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Real Firebase project ids (staging + production), assembled so this file
 * never contains them verbatim. Both are forbidden: a baked-in fallback is the
 * same bug whichever environment it points at.
 */
const FORBIDDEN_PROJECT_IDS = [
  ["burgonomics", "7faa8"].join("-"),
  ["burgonomics", "prod"].join("-"),
];

/** Text sources only: a hardcoded base can only live in one of these. */
const SOURCE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
  ".css",
  ".scss",
  ".md",
  ".html",
  ".txt",
  ".yml",
  ".yaml",
]);

const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/;
const SRC_DIR = join(process.cwd(), "src");

function walk(directory: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) {
      found.push(...walk(full));
    } else if (entry.isFile() && SOURCE_EXTENSIONS.has(extname(entry.name))) {
      found.push(full);
    }
  }
  return found;
}

describe("no real Firebase project literal in shipped sources", () => {
  const files = walk(SRC_DIR);
  const productionFiles = files.filter((file) => !TEST_FILE.test(file));

  it("scans the whole source tree (guard against a broken walk)", () => {
    // A silently empty walk must fail loudly instead of "passing".
    expect(files.length).toBeGreaterThan(300);
    expect(productionFiles.length).toBeGreaterThan(300);
  });

  it("no non-test file under src/ names a real Firebase project", () => {
    const offenders = productionFiles
      .filter((file) => {
        const contents = readFileSync(file, "utf8");
        return FORBIDDEN_PROJECT_IDS.some((id) => contents.includes(id));
      })
      .map((file) => relative(SRC_DIR, file).split("\\").join("/"));

    expect(offenders).toEqual([]);
  });
});
