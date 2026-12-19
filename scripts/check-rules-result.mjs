#!/usr/bin/env node
/**
 * Integrity gate for the Firestore rules suite JSON summary.
 *
 * `vitest run tests/rules` exits 0 when every test is skipped, so the process
 * exit code alone cannot prove the rules were actually tested. Both the local
 * runner (scripts/test-rules.mjs) and the CI `rules` job write the JSON
 * reporter output and run this gate: it fails closed unless the summary shows
 * at least MIN_PASSED_RULES_TESTS passed, 0 failed and 0 pending, AND the
 * `testResults` inventory is exactly EXPECTED_RULES_TEST_FILES with every
 * assertion passed. The floor alone cannot notice a deleted file: the suite
 * has far more than 146 tests, so one file's tests can disappear and the
 * remainder still clears the floor.
 *
 * Usage: node scripts/check-rules-result.mjs <result.json> [--cleanup]
 */
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Floor of rules tests that must actually pass. Raise it with the suite. */
export const MIN_PASSED_RULES_TESTS = 146;

/**
 * Every rules test file the report must contain, each fully passed.
 *
 * This is the inventory half of the gate, deliberately committed rather than
 * read from disk: a file deleted from the repository must turn the gate red,
 * which cannot happen if the expectation is derived from what is left. Adding
 * or removing a rules file is therefore an explicit edit here, reviewed with
 * the suite change (the guard test keeps this list equal to tests/rules).
 */
export const EXPECTED_RULES_TEST_FILES = [
  "branch-announcement-shape.rules.test.ts",
  "branch-announcements.rules.test.ts",
  "branch-customer-privilege.rules.test.ts",
  "chat-suspended-staff.rules.test.ts",
  "coupon-authority.rules.test.ts",
  "firestore.rules.test.ts",
  "franchise-privacy.rules.test.ts",
  "hardening-1104.rules.test.ts",
  "monthly-fee.rules.test.ts",
  "notification-server-only.rules.test.ts",
  "order-dispatch-fields-server-owned.rules.test.ts",
  "order-ratings-server-only.rules.test.ts",
  "order-server-only.rules.test.ts",
  "orders-security-r1.rules.test.ts",
  "receipt-evidence.rules.test.ts",
  "regression.chat-create-mask.rules.test.ts",
  "store-close-clamp-2step.rules.test.ts",
  "ticket-resolution-lease.rules.test.ts",
  "users-fcm-tokens.rules.test.ts",
];

/**
 * Stable rules-file name from a vitest `testResults[].name`. The JSON reporter
 * writes an absolute, platform-specific filepath (backslashes on Windows), so
 * the comparison is on the basename after the `tests/rules/` segment.
 * @param {unknown} reportPath
 * @returns {string}
 */
function rulesFileFromReportPath(reportPath) {
  const normalized = String(reportPath ?? "").replace(/\\/g, "/");
  const marker = "tests/rules/";
  const index = normalized.lastIndexOf(marker);
  return index === -1
    ? (normalized.split("/").pop() ?? "")
    : normalized.slice(index + marker.length);
}

/**
 * Parse the written JSON report. A missing or unreadable file is an error,
 * never a pass.
 * @param {string} file
 * @returns {{ summary?: unknown, error?: string }}
 */
export function readRulesResult(file) {
  if (!existsSync(file)) return { error: `rules result JSON was not written (${file})` };
  try {
    return { summary: JSON.parse(readFileSync(file, "utf8")) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { error: `rules result JSON could not be parsed: ${message}` };
  }
}

/**
 * Integrity problems in one parsed vitest JSON summary. Empty means green.
 * Missing counts read as 0, so a truncated report can never look green.
 * The `testResults` inventory is checked too: a report is red when a pinned
 * rules file is absent, unexpected, or has any assertion that did not pass.
 * @param {unknown} summary
 * @returns {string[]}
 */
export function rulesResultProblems(summary) {
  if (summary === null || typeof summary !== "object" || Array.isArray(summary)) {
    return ["rules result JSON is not an object"];
  }
  const count = (key) => Number(summary[key] ?? 0);
  const passed = count("numPassedTests");
  const failed = count("numFailedTests");
  const pending = count("numPendingTests");
  const problems = [];
  if (!Number.isFinite(passed) || passed < MIN_PASSED_RULES_TESTS) {
    problems.push(`passed=${passed} (requires >=${MIN_PASSED_RULES_TESTS})`);
  }
  if (!Number.isFinite(failed) || failed !== 0) problems.push(`failed=${failed} (requires 0)`);
  if (!Number.isFinite(pending) || pending !== 0) problems.push(`pending=${pending} (requires 0)`);

  const testResults = summary.testResults;
  if (!Array.isArray(testResults)) {
    problems.push("testResults missing: cannot verify the rules file inventory");
    return problems;
  }
  const reported = new Set();
  for (const fileResult of testResults) {
    if (fileResult === null || typeof fileResult !== "object") {
      problems.push("testResults contains a non-object entry");
      continue;
    }
    const name = rulesFileFromReportPath(fileResult.name);
    if (!EXPECTED_RULES_TEST_FILES.includes(name)) {
      problems.push(
        `unexpected rules test file ${name || "<unnamed>"} (update EXPECTED_RULES_TEST_FILES)`,
      );
      continue;
    }
    reported.add(name);
    const assertions = Array.isArray(fileResult.assertionResults)
      ? fileResult.assertionResults
      : [];
    if (assertions.length === 0) {
      problems.push(`rules file ${name} has no assertion results (not run?)`);
      continue;
    }
    const notPassed = assertions.filter((assertion) => assertion?.status !== "passed");
    if (notPassed.length > 0) {
      problems.push(`rules file ${name} has ${notPassed.length} non-passed assertion(s)`);
    }
    if (fileResult.status !== undefined && fileResult.status !== "passed") {
      problems.push(`rules file ${name} reported status=${String(fileResult.status)}`);
    }
  }
  for (const expected of EXPECTED_RULES_TEST_FILES) {
    if (!reported.has(expected)) problems.push(`missing rules test file ${expected}`);
  }
  return problems;
}

/**
 * CLI: validate one result file. Exit 0 green, 1 red, 2 usage.
 * `--cleanup` removes the report afterwards (CI writes it into the checkout).
 * @param {string[]} argv
 * @returns {number} exit code
 */
export function main(argv) {
  const cleanup = argv.includes("--cleanup");
  const files = argv.filter((arg) => !arg.startsWith("--"));
  const unknown = argv.filter((arg) => arg.startsWith("--") && arg !== "--cleanup");
  if (files.length !== 1 || unknown.length > 0) {
    console.error("usage: node scripts/check-rules-result.mjs <result.json> [--cleanup]");
    return 2;
  }
  const file = files[0];
  try {
    const { summary, error } = readRulesResult(file);
    if (error) {
      console.error(`RULES GATE RED: ${error}`);
      return 1;
    }
    const problems = rulesResultProblems(summary);
    if (problems.length > 0) {
      console.error(`RULES GATE RED: rules gate integrity failed: ${problems.join("; ")}`);
      return 1;
    }
    console.log(`RULES GATE GREEN: ${MIN_PASSED_RULES_TESTS}+ passed, 0 failed, 0 pending`);
    return 0;
  } finally {
    if (cleanup) {
      try {
        if (existsSync(file)) unlinkSync(file);
      } catch {
        // cleanup only
      }
    }
  }
}

const invokedDirectly =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) process.exitCode = main(process.argv.slice(2));
