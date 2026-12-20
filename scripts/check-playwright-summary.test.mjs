import { test } from "node:test";
import assert from "node:assert/strict";
import { collectTests, parseArgs, summaryProblems } from "./check-playwright-summary.mjs";

/** A one-suite report in the shape the Playwright JSON reporter writes. */
const report = (entries) => ({
  suites: [
    {
      title: "sticky-scrollport.spec.ts",
      specs: entries.map(([title, status]) => ({ title, tests: [{ title, status }] })),
    },
  ],
});

test("a served gate with real passes and the documented skip is clean", () => {
  const entries = [
    ["root overflow", "expected"],
    ...Array.from({ length: 6 }, (_, index) => [`matrix ${index}`, "expected"]),
    ["short empty UI is SKIPPED, blank still fails", "skipped"],
  ];
  assert.deepEqual(
    summaryProblems(report(entries), {
      minExpected: 7,
      allowedSkips: ["short empty UI is SKIPPED"],
    }),
    [],
  );
});

test("an all-skipped report is never a pass", () => {
  const problems = summaryProblems(report([["root overflow", "skipped"]]), { minExpected: 7 });
  assert.ok(problems.some((problem) => /only 0 test\(s\) passed/.test(problem)));
  assert.ok(problems.some((problem) => /unexpected skip/.test(problem)));
});

test("a skip outside the allowlist is reported by title", () => {
  const problems = summaryProblems(
    report([
      ["root overflow", "skipped"],
      ["matrix", "expected"],
    ]),
    {
      minExpected: 1,
      allowedSkips: ["short empty UI is SKIPPED"],
    },
  );
  assert.deepEqual(problems, ['unexpected skip: "root overflow"']);
});

test("an empty report is a failure, not a vacuous pass", () => {
  assert.deepEqual(summaryProblems({ suites: [] }), [
    "report contains no tests: the gate ran nothing",
  ]);
});

test("unexpected failures are reported", () => {
  assert.ok(
    summaryProblems(report([["broken", "unexpected"]]), { minExpected: 0 }).some((problem) =>
      /failed unexpectedly/.test(problem),
    ),
  );
});

test("nested suites are flattened", () => {
  const nested = {
    suites: [
      {
        specs: [],
        suites: [{ specs: [{ title: "deep", tests: [{ status: "expected" }] }] }],
      },
    ],
  };
  assert.deepEqual(collectTests(nested), [{ title: "deep", status: "expected" }]);
});

test("CLI arguments are strict", () => {
  assert.deepEqual(parseArgs(["report.json", "--min-expected=7", "--allow-skip=known skip"]), {
    reportPath: "report.json",
    options: { minExpected: 7, allowedSkips: ["known skip"] },
  });
  assert.throws(() => parseArgs([]), /usage/);
  assert.throws(() => parseArgs(["report.json", "--min-expected=-1"]), /non-negative/);
  assert.throws(() => parseArgs(["report.json", "--allow-skip="]), /title substring/);
  assert.throws(() => parseArgs(["report.json", "--wat=1"]), /unknown argument/);
});
