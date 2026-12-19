/**
 * Static (pure) contract test for the rules-suite integrity gate:
 * scripts/check-rules-result.mjs, the CI `rules` job step that runs it, and
 * the local runner that shares it. No emulator, no network, no installs.
 *
 * WHY THIS EXISTS
 * ---------------
 * `vitest run tests/rules` exits 0 when every test is skipped, so the
 * emulator's exit code alone cannot gate the rules job. CI and
 * scripts/test-rules.mjs therefore parse the JSON reporter summary and fail
 * closed unless it shows >=146 passed, 0 failed, 0 pending, and exactly the
 * pinned rules-file inventory with every assertion passed. This file proves
 * the pure gate rejects a skipped/failed report and a report missing a pinned
 * file, that the pinned inventory matches tests/rules on disk, and that ci.yml
 * keeps the step wired to the same report file the suite writes.
 *
 * Run: node --test tests/ci/rules-result-integrity.workflow.test.mjs
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

import {
  EXPECTED_RULES_TEST_FILES,
  MIN_PASSED_RULES_TESTS,
  main,
  readRulesResult,
  rulesResultProblems,
} from "../../scripts/check-rules-result.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..");
const CI_REL = ".github/workflows/ci.yml";
const CI_TEXT = readFileSync(path.join(REPO_ROOT, CI_REL), "utf8").replace(/\r\n?/g, "\n");

/** One passing rules file in the shape the vitest JSON reporter writes. */
const greenFile = (name) => ({
  name: `tests/rules/${name}`,
  status: "passed",
  assertionResults: [{ title: name, status: "passed" }],
});

/** A green summary at the floor: every pinned file present and passing. */
const greenSummary = () => ({
  numPassedTests: MIN_PASSED_RULES_TESTS,
  numFailedTests: 0,
  numPendingTests: 0,
  testResults: EXPECTED_RULES_TEST_FILES.map(greenFile),
});

/** Parse ci.yml with an installed parser (never installs one). */
function loadCi() {
  const req = createRequire(import.meta.url);
  let parser;
  try {
    parser = req("yaml");
  } catch {
    parser = req("js-yaml");
  }
  const parse = typeof parser.parse === "function" ? parser.parse : parser.load;
  return parse(CI_TEXT);
}

const ciDocument = loadCi();
const rulesSteps = ciDocument?.jobs?.rules?.steps ?? [];
const stepRun = (step) => (typeof step?.run === "string" ? step.run : "");
const emulatorStep = rulesSteps.find((step) => /firebase\s+emulators:exec/.test(stepRun(step)));
const gateStep = rulesSteps.find((step) => /check-rules-result\.mjs/.test(stepRun(step)));

// ---------------------------------------------------------------------------
// The CI wiring: the suite writes a JSON summary, the gate reads that exact
// file, and nothing may turn a red summary into a warning.
// ---------------------------------------------------------------------------

test("ci.yml parses and the rules job keeps its steps", () => {
  assert.ok(ciDocument && typeof ciDocument === "object", "ci.yml must parse to a mapping");
  assert.ok(Array.isArray(rulesSteps) && rulesSteps.length > 0, "the rules job must keep steps");
});

test("the rules suite writes the JSON summary the gate reads", () => {
  assert.ok(emulatorStep, "the emulator step must exist");
  const run = stepRun(emulatorStep);
  assert.match(run, /tests\/rules/, "the suite must target the rules directory");
  assert.match(run, /--reporter=json\b/, "the JSON reporter must be enabled");
  assert.equal(
    /--outputFile=(\S+)/.exec(run)?.[1],
    "rules-result.json",
    "the report file is the contract with the gate",
  );
});

test("ci.yml enforces the summary integrity after the suite", () => {
  assert.ok(gateStep, "an integrity step running scripts/check-rules-result.mjs must exist");
  const run = stepRun(gateStep);
  assert.match(
    run,
    /check-rules-result\.mjs\s+rules-result\.json/,
    "the gate must read the report the suite wrote",
  );
  assert.match(run, /--cleanup/, "the report must be cleaned up after the gate");
  assert.equal(
    gateStep.if,
    undefined,
    "the integrity step must not be conditional (a failed suite already fails the job)",
  );
  assert.equal(
    gateStep["continue-on-error"],
    undefined,
    "a red summary must fail the job, never just log",
  );
  assert.ok(
    rulesSteps.indexOf(gateStep) > rulesSteps.indexOf(emulatorStep),
    "the gate must run after the suite",
  );
});

test("the local runner and CI share the same integrity helper", () => {
  assert.ok(
    existsSync(path.join(REPO_ROOT, "scripts", "check-rules-result.mjs")),
    "the shared checker must exist",
  );
  const runner = readFileSync(path.join(REPO_ROOT, "scripts", "test-rules.mjs"), "utf8");
  assert.match(
    runner,
    /from "\.\/check-rules-result\.mjs"/,
    "test-rules.mjs must import the shared gate",
  );
  assert.match(runner, /rulesResultProblems\(/, "the local runner must apply the same check");
});

// ---------------------------------------------------------------------------
// The pure gate: a skipped or failed report can never look green.
// ---------------------------------------------------------------------------

test("a real run at or above the floor passes", () => {
  assert.deepEqual(rulesResultProblems(greenSummary()), []);
  assert.deepEqual(
    rulesResultProblems({ ...greenSummary(), numPassedTests: MIN_PASSED_RULES_TESTS + 12 }),
    [],
  );
});

test("the pinned inventory is exactly the rules files on disk", () => {
  const onDisk = readdirSync(path.join(REPO_ROOT, "tests", "rules"))
    .filter((name) => name.endsWith(".rules.test.ts"))
    .sort();
  assert.ok(onDisk.length > 0, "tests/rules must still contain rules tests");
  assert.deepEqual(
    [...EXPECTED_RULES_TEST_FILES].sort(),
    onDisk,
    "EXPECTED_RULES_TEST_FILES must match tests/rules: adding or deleting a rules file is an explicit manifest edit",
  );
});

test("a report missing a pinned rules file is red and names the file", () => {
  const missing = EXPECTED_RULES_TEST_FILES[0];
  const summary = greenSummary();
  // Counts and the floor stay green: only the inventory can notice this.
  summary.testResults = summary.testResults.filter(
    (file) => file.name !== `tests/rules/${missing}`,
  );
  const problems = rulesResultProblems(summary);
  assert.ok(
    problems.some((problem) => problem.includes(missing)),
    `a missing ${missing} must be named, got: ${problems.join("; ")}`,
  );
});

test("a report with an unexpected rules file is red until the manifest is updated", () => {
  const summary = greenSummary();
  summary.testResults.push(greenFile("new-unpinned.rules.test.ts"));
  const problems = rulesResultProblems(summary);
  assert.ok(
    problems.some((problem) =>
      /unexpected rules test file new-unpinned\.rules\.test\.ts/.test(problem),
    ),
    problems.join("; "),
  );
});

test("a pinned file whose assertions did not all pass is red even at the pass floor", () => {
  const pinned = EXPECTED_RULES_TEST_FILES[0];
  const summary = greenSummary();
  summary.testResults[0] = {
    ...summary.testResults[0],
    assertionResults: [{ title: "skipped", status: "skipped" }],
  };
  const problems = rulesResultProblems(summary);
  assert.ok(
    problems.some((problem) => problem.includes(pinned) && /non-passed/.test(problem)),
    problems.join("; "),
  );
});

test("Windows absolute report paths normalise to the pinned inventory", () => {
  const summary = greenSummary();
  summary.testResults = summary.testResults.map((file) => ({
    ...file,
    name: `C:\\runner\\_work\\burgonomics\\tests\\rules\\${file.name.split("/").pop()}`,
  }));
  assert.deepEqual(rulesResultProblems(summary), []);
});

test("an all-skipped run fails: vitest exit 0 is not a pass", () => {
  const problems = rulesResultProblems({
    numPassedTests: 0,
    numFailedTests: 0,
    numPendingTests: 150,
  });
  assert.ok(
    problems.some((problem) => /passed=0/.test(problem)),
    problems.join("; "),
  );
  assert.ok(
    problems.some((problem) => /pending=150/.test(problem)),
    problems.join("; "),
  );
});

test("a run with one failed test fails", () => {
  const problems = rulesResultProblems({
    numPassedTests: 150,
    numFailedTests: 1,
    numPendingTests: 0,
  });
  assert.ok(
    problems.some((problem) => /failed=1/.test(problem)),
    problems.join("; "),
  );
});

test("a run below the pass floor fails", () => {
  const problems = rulesResultProblems({
    numPassedTests: MIN_PASSED_RULES_TESTS - 1,
    numFailedTests: 0,
    numPendingTests: 0,
  });
  assert.ok(problems.length > 0, "one test short of the floor is still red");
});

test("a truncated or non-object report fails closed", () => {
  for (const summary of [
    {},
    null,
    [],
    "green",
    { numPassedTests: "many" },
    { ...greenSummary(), testResults: "not an array" },
    { ...greenSummary(), testResults: [null] },
  ]) {
    assert.ok(
      rulesResultProblems(summary).length > 0,
      `${JSON.stringify(summary)} must be rejected, not treated as green`,
    );
  }
});

test("readRulesResult fails closed on a missing or malformed report", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "rules-result-"));
  try {
    assert.match(readRulesResult(path.join(dir, "absent.json")).error, /was not written/);

    const malformedPath = path.join(dir, "malformed.json");
    writeFileSync(malformedPath, "{not json", "utf8");
    assert.match(readRulesResult(malformedPath).error, /could not be parsed/);

    const validPath = path.join(dir, "valid.json");
    writeFileSync(validPath, JSON.stringify(greenSummary()), "utf8");
    assert.deepEqual(rulesResultProblems(readRulesResult(validPath).summary), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the CLI cleans up the report whether the gate is green or red", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "rules-result-cli-"));
  try {
    const file = path.join(dir, "rules-result.json");
    writeFileSync(file, JSON.stringify(greenSummary()), "utf8");
    assert.equal(main([file, "--cleanup"]), 0);
    assert.equal(existsSync(file), false, "a green report must be removed");

    writeFileSync(
      file,
      JSON.stringify({ numPassedTests: 0, numFailedTests: 0, numPendingTests: 10 }),
      "utf8",
    );
    assert.equal(main([file, "--cleanup"]), 1);
    assert.equal(existsSync(file), false, "a red report must be removed too");

    assert.equal(main([]), 2, "no file argument is a usage error");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
