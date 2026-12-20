// Refuse a served Playwright gate that silently skipped.
//
// Playwright exits 0 when every test is skipped, so a required browser gate
// that lost its target (or was narrowed to skips) would look green. This
// parses the JSON reporter output and fails unless enough tests actually ran
// and every skip is an explicitly allowed, documented one.
//
// Usage:
//   node scripts/check-playwright-summary.mjs <report.json> \
//     --min-expected=7 [--allow-skip=<title substring>]...
//
// Exit code 0 only when the report is non-empty, has no unexpected failures,
// at least --min-expected passed tests, and no skip outside --allow-skip.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** Flatten every test of every nested suite to { title, status }. */
export function collectTests(report) {
  const tests = [];
  const walk = (suite) => {
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests ?? []) {
        tests.push({ title: spec.title ?? test.title ?? "", status: test.status ?? "unknown" });
      }
    }
    for (const child of suite.suites ?? []) walk(child);
  };
  for (const suite of report.suites ?? []) walk(suite);
  return tests;
}

/**
 * Problems with a Playwright JSON report (empty means the gate really ran).
 * Playwright statuses: expected = passed, unexpected = failed, skipped.
 */
export function summaryProblems(report, { minExpected = 0, allowedSkips = [] } = {}) {
  const tests = collectTests(report);
  const count = (status) => tests.filter((test) => test.status === status).length;
  const problems = [];
  if (tests.length === 0) problems.push("report contains no tests: the gate ran nothing");
  const unexpected = count("unexpected");
  const expected = count("expected");
  if (unexpected > 0) problems.push(`${unexpected} test(s) failed unexpectedly`);
  if (expected < minExpected) {
    problems.push(`only ${expected} test(s) passed; the gate requires at least ${minExpected}`);
  }
  for (const test of tests.filter((entry) => entry.status === "skipped")) {
    const allowed = allowedSkips.some((needle) => test.title.includes(needle));
    if (!allowed) problems.push(`unexpected skip: "${test.title}"`);
  }
  return problems;
}

export function parseArgs(argv) {
  const [reportPath, ...rest] = argv;
  if (!reportPath || reportPath.startsWith("--")) {
    throw new Error(
      "usage: node scripts/check-playwright-summary.mjs <report.json> [--min-expected=N] [--allow-skip=<title>]...",
    );
  }
  const options = { minExpected: 0, allowedSkips: [] };
  for (const arg of rest) {
    const match = /^--(min-expected|allow-skip)=(.*)$/.exec(arg);
    if (!match) throw new Error(`unknown argument: ${arg}`);
    if (match[1] === "min-expected") {
      const value = Number(match[2]);
      if (!Number.isInteger(value) || value < 0) {
        throw new Error(`--min-expected must be a non-negative integer, got ${match[2]}`);
      }
      options.minExpected = value;
    } else {
      if (!match[2]) throw new Error("--allow-skip needs a title substring");
      options.allowedSkips.push(match[2]);
    }
  }
  return { reportPath, options };
}

export function main(argv = process.argv.slice(2)) {
  const { reportPath, options } = parseArgs(argv);
  const report = JSON.parse(readFileSync(reportPath, "utf8"));
  const problems = summaryProblems(report, options);
  if (problems.length > 0) {
    for (const problem of problems) console.error(`::error::${problem}`);
    return 1;
  }
  const tests = collectTests(report);
  const passed = tests.filter((test) => test.status === "expected").length;
  const skipped = tests.filter((test) => test.status === "skipped").length;
  console.log(`Playwright summary OK: ${passed} passed, ${skipped} allowed skip(s).`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  }
}
