#!/usr/bin/env node
/**
 * Integrity gate for the Firestore rules suite JSON summary.
 *
 * `vitest run tests/rules` exits 0 when every test is skipped, so the process
 * exit code alone cannot prove the rules were actually tested. Both the local
 * runner (scripts/test-rules.mjs) and the CI `rules` job write the JSON
 * reporter output and run this gate: it fails closed unless the summary shows
 * at least MIN_PASSED_RULES_TESTS passed, 0 failed and 0 pending.
 *
 * Usage: node scripts/check-rules-result.mjs <result.json> [--cleanup]
 */
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Floor of rules tests that must actually pass. Raise it with the suite. */
export const MIN_PASSED_RULES_TESTS = 146;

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
