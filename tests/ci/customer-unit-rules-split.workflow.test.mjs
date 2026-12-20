/**
 * Static (pure) contract test for the CI **unit / rules routing** in
 * .github/workflows/ci.yml — no emulator, no network, no installs.
 *
 * WHY THIS EXISTS
 * ---------------
 * `ci.yml`'s `web` job used to run `npx vitest run`, which collects everything
 * under `vitest.config.ts`'s `include` — including `tests/rules/**`. The
 * Firestore-rules files need a live Firestore emulator, so the unit job failed
 * them while the dedicated, emulator-backed `rules` job passed the very same
 * tests. The routing now is:
 *
 *   web   -> `npm test`      (= `vitest run --exclude "tests/rules/**"`)
 *   rules -> emulator + the FULL `tests/rules` directory
 *
 * Both halves are asserted, because either half alone is a regression:
 *   - if `web` runs rules again, the unit job fails without an emulator;
 *   - if `rules` narrows or becomes conditional, rules coverage silently drops
 *     while `web`'s exclude makes the suite look green.
 *
 * The exclude glob and the rules-job target must cover the same directory, which
 * is checked against the real filesystem, not against a hardcoded file list — so
 * a newly added `tests/rules/*.rules.test.ts` is covered by construction.
 *
 * Run: node --test tests/ci/customer-unit-rules-split.workflow.test.mjs
 */
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..");
const CI_REL = ".github/workflows/ci.yml";
const CLAIMED_RULES_DIR = "tests/rules";

const CI_TEXT = readFileSync(path.join(REPO_ROOT, CI_REL), "utf8").replace(/\r\n?/g, "\n");
const PACKAGE_JSON = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));

const WEB_JOB = "web";
const RULES_JOB = "rules";

/**
 * The exact `run:` sequence the `web` job must keep. Pinning the whole list (not
 * just the last step) is what makes "all gates unchanged except one invocation"
 * checkable: build, typecheck and lint must still gate the unit suite, and the
 * unit suite must be the package script rather than a hand-written vitest call.
 */
const EXPECTED_WEB_RUNS = [
  // Lifecycle scripts stay disabled in every lane (DEPENDENCIES policy).
  "npm ci --ignore-scripts --legacy-peer-deps",
  "node --test tests/ci/customer-unit-rules-split.workflow.test.mjs",
  "node --test tests/ci/rules-result-integrity.workflow.test.mjs",
  // W29-R2-P3-1: the emulator lane's contract test used to run only from the
  // lane's own self-check step. ci.yml runs it with its three siblings, so
  // deleting that step cannot silently disable the guard.
  "node --test tests/ci/customer-emulator-lane.workflow.test.mjs",
  // W27-R2-P2: the Playwright job's wiring (it runs the tests/playwright
  // suites that were documented CI-mandatory but executed nowhere).
  "node --test tests/ci/customer-playwright-gate.workflow.test.mjs",
  // 2026-11-30: the native/release static guards (scripts/*.test.{cjs,mjs})
  // and the stdlib Python archive/privacy guards (scripts/test_*.py) run as
  // gates; they ran in no CI before.
  'node --test "scripts/*.test.cjs" "scripts/*.test.mjs"',
  'python3 -m unittest discover -s scripts -p "test_*.py"',
  // W8-R2-F6: the committed legal HTML pages must match the legal source BEFORE
  // the build regenerates them in its prebuild step. Read-only --check, no writes.
  "npx tsx scripts/render-legal-html.ts --check",
  "npm run build -- --mode staging",
  "node scripts/check-boot-budget.mjs",
  "npx tsc -p tsconfig.json --noEmit",
  // W6-R2-F4: tsconfig.json excludes tests/**, so the co-located suites are
  // typechecked by their own program (tsconfig.test.json). Dropping this step
  // silently returns them to transpile-only checking.
  "npx tsc -p tsconfig.test.json --noEmit",
  // Wave 34: scripts/**/*.ts runs through tsx in no other tsc program.
  "npx tsc -p tsconfig.scripts.json --noEmit",
  // Wave 34: the emulator lane's scoped typecheck program was documented but
  // never run by CI or npm. It is a static tsc pass, not an emulator boot.
  "npx tsc -p tests/emulator/tsconfig.json --noEmit",
  "npm run lint",
  "npm test",
];

/** Tokens that must never appear in the web job: they mean rules leaked back in. */
const WEB_FORBIDDEN = ["vitest", "firebase", "emulator", "tests/rules", "--exclude"];

/**
 * A static workflow-contract test under tests/ci/ only READS workflow files:
 * it boots no emulator and runs no rules suite. One of its file names contains
 * "emulator" by construction (customer-emulator-lane.workflow.test.mjs), so
 * those steps are exempt from the token scan below. The exemption is narrow on
 * purpose: exactly `node --test tests/ci/<name>.workflow.test.mjs`, and the
 * step may carry nothing beyond `run`/`name` (no env/if/continue-on-error that
 * could smuggle a real emulator or rules invocation past the scan).
 */
const STATIC_CONTRACT_RUN = /^node --test tests\/ci\/[\w.-]+\.workflow\.test\.mjs$/;
function isStaticContractStep(step) {
  return (
    STATIC_CONTRACT_RUN.test(stepRun(step)) &&
    Object.keys(step).every((key) => key === "run" || key === "name")
  );
}

/**
 * The one other deliberately narrow exemption (Wave 34): the emulator lane's
 * scoped TYPE program is a static `tsc` pass over tests/emulator/**; it boots no
 * emulator and reads no rules. The command must be exact, and the step may carry
 * nothing beyond `run`/`name` — an env/if/continue-on-error block could smuggle a
 * real emulator or rules invocation past the token scan.
 */
const EMULATOR_TYPECHECK_RUN = "npx tsc -p tests/emulator/tsconfig.json --noEmit";
function isEmulatorTypecheckStep(step) {
  return (
    stepRun(step) === EMULATOR_TYPECHECK_RUN &&
    Object.keys(step).every((key) => key === "run" || key === "name")
  );
}

function isExemptStep(step) {
  return isStaticContractStep(step) || isEmulatorTypecheckStep(step);
}

/** WEB_FORBIDDEN tokens mentioned by any step that is not narrowly exempt. */
function forbiddenMentions(steps) {
  const serialized = JSON.stringify(steps.filter((step) => !isExemptStep(step))).toLowerCase();
  return WEB_FORBIDDEN.filter((token) => serialized.includes(token.toLowerCase()));
}

function loadYamlParser() {
  // Same policy as the sibling workflow guard: use an installed parser, never
  // install one. `yaml` is preferred; `js-yaml` is a declared devDependency.
  const req = createRequire(import.meta.url);
  const paths = [path.join(REPO_ROOT, "node_modules")];
  for (const name of ["yaml", "js-yaml"]) {
    try {
      const pkgPath = req.resolve(`${name}/package.json`, { paths }).split("\\").join("/");
      const pkgJson = JSON.parse(readFileSync(pkgPath, "utf8"));
      // Resolve the package's declared entry (yaml -> ./dist/index.js); a
      // synthesized <pkg>/index.js path throws and silently downgrades the run.
      const mod = req(name, { paths });
      return { name: pkgJson.name, version: pkgJson.version, mod };
    } catch {
      /* next candidate */
    }
  }
  return null;
}

const parser = loadYamlParser();

function loadCi() {
  assert.ok(parser, "a local YAML parser (yaml or js-yaml) must be resolvable — no installs");
  if (parser.name === "yaml") return parser.mod.parse(CI_TEXT);
  return parser.mod.load(CI_TEXT);
}

function jobSteps(document, jobName) {
  const job = document?.jobs?.[jobName];
  assert.ok(job, `ci.yml must define the "${jobName}" job`);
  return Array.isArray(job.steps) ? job.steps : [];
}

/** A step's `run:` script, with shell line-continuations and blank lines removed. */
function stepRun(step) {
  const raw = typeof step?.run === "string" ? step.run : "";
  return raw
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

function runScripts(steps) {
  return steps.map(stepRun).filter(Boolean);
}

function isUnsafeValue(value) {
  // `continue-on-error: ${{ ... }}` is not a decision this guard can evaluate.
  return value !== undefined && value !== false && value !== null;
}

const document = loadCi();
const webSteps = jobSteps(document, WEB_JOB);
const rulesSteps = jobSteps(document, RULES_JOB);
const webRuns = runScripts(webSteps);
const rulesRuns = runScripts(rulesSteps);

// ---------------------------------------------------------------------------

test("ci.yml parses and both routing jobs exist", () => {
  assert.equal(parser !== null, true, "YAML parser resolved");
  assert.ok(document && typeof document === "object", "ci.yml must parse to a mapping");
  assert.ok(document.jobs && typeof document.jobs === "object", "ci.yml must define jobs");
  assert.ok(document.jobs[WEB_JOB], `"${WEB_JOB}" job missing`);
  assert.ok(document.jobs[RULES_JOB], `"${RULES_JOB}" job missing`);
  assert.ok(webRuns.length >= 5, `web job should keep its gates, saw ${webRuns.length} run steps`);
});

test("web job keeps build + typecheck + lint and runs the unit script, in order", () => {
  assert.deepEqual(
    webRuns,
    EXPECTED_WEB_RUNS,
    `web job run steps changed. Expected exactly:\n  ${EXPECTED_WEB_RUNS.join("\n  ")}\n` +
      `got:\n  ${webRuns.join("\n  ")}\n` +
      "Routing rule: the unit step must be `npm test` (package script excludes tests/rules/**), " +
      "and no other gate may be added, dropped or reordered.",
  );
});

test("web job measures the boot budget on the bundle it just built, with no credentials", () => {
  const buildStep = webSteps.find((step) => stepRun(step) === "npm run build -- --mode staging");
  assert.ok(buildStep, "the web bundle must be built before the boot budget is measured");
  const budgetStep = webSteps[webSteps.indexOf(buildStep) + 1];
  assert.equal(
    stepRun(budgetStep),
    "node scripts/check-boot-budget.mjs",
    "the guard must run immediately after the build, on the same dist/",
  );
  for (const step of [buildStep, budgetStep]) {
    assert.equal(
      isUnsafeValue(step["continue-on-error"]),
      false,
      "a build or budget failure must fail the PR, not just log a warning",
    );
  }
  assert.doesNotMatch(
    stepRun(budgetStep),
    /--budget=/,
    "CI must use the default budget from the script; overrides are for local verification",
  );
  assert.equal(
    buildStep.env,
    undefined,
    "the compile-check build must carry no env block: no keys, not even synthetic ones",
  );
  assert.doesNotMatch(
    JSON.stringify(webSteps),
    /rzp_live_/,
    "no live-shaped payment key may be committed to the workflow",
  );
});

test("web job runs no rules test and boots no emulator", () => {
  const scanned = webSteps.filter((step) => !isExemptStep(step));
  assert.ok(
    scanned.length < webSteps.length,
    "an exempt step must be recognized, or the exemption is dead code",
  );
  // Both exemptions must be live: the static contract tests and the exact
  // static emulator typecheck (Wave 34). A stale exemption is how a forbidden
  // token silently becomes allowed again.
  assert.ok(webSteps.some(isStaticContractStep), "a static workflow-contract step must be exempt");
  assert.ok(
    webSteps.some(isEmulatorTypecheckStep),
    "the exact static emulator typecheck step must be exempt",
  );
  assert.deepEqual(
    forbiddenMentions(webSteps),
    [],
    `web job must not mention ${WEB_FORBIDDEN.join(", ")} outside the narrow exemptions — ` +
      "rules tests need the emulator and belong to the rules job",
  );
  // The unit step must be the package script, never a hand-rolled vitest call.
  assert.equal(
    webRuns.filter((run) => /^npm (run )?test\b/.test(run)).length,
    1,
    "exactly one unit-test invocation (`npm test`) must exist in the web job",
  );
});

test("the web-job emulator exemption is narrow: a real emulator/rules step still fails", () => {
  // Positive: the exact static typecheck, alone, is exempt.
  assert.deepEqual(forbiddenMentions([{ run: EMULATOR_TYPECHECK_RUN }]), []);
  assert.deepEqual(
    forbiddenMentions([{ run: EMULATOR_TYPECHECK_RUN, name: "Emulator types" }]),
    [],
  );

  // Negative: the same command with env / if / continue-on-error is not exempt.
  for (const extra of [{ env: { CI: "1" } }, { if: "always()" }, { "continue-on-error": true }]) {
    assert.ok(
      forbiddenMentions([{ run: EMULATOR_TYPECHECK_RUN, ...extra }]).includes("emulator"),
      `a typecheck step carrying ${JSON.stringify(extra)} must not be exempt`,
    );
  }

  // Negative: a near-miss command (no --noEmit) is not the pinned step.
  assert.ok(
    forbiddenMentions([{ run: "npx tsc -p tests/emulator/tsconfig.json" }]).includes("emulator"),
  );

  // Negative: a real emulator/rules invocation is still refused, even beside
  // the exempt typecheck.
  const rulesRun = 'npx firebase emulators:exec --only firestore "npx vitest run tests/rules"';
  const mentions = forbiddenMentions([{ run: EMULATOR_TYPECHECK_RUN }, { run: rulesRun }]);
  for (const token of ["vitest", "firebase", "emulator", "tests/rules"]) {
    assert.ok(mentions.includes(token), `a real rules run must still trip "${token}"`);
  }
});

test("package.json `test` really excludes the whole rules directory", () => {
  const script = PACKAGE_JSON?.scripts?.test;
  assert.equal(typeof script, "string", "package.json must keep a `test` script");
  assert.match(script, /\bvitest run\b/, "`test` must still be a vitest run");
  assert.match(
    script,
    /--exclude\s+"?tests\/rules\/(?:\*\*)?/,
    `\`test\` must exclude tests/rules/** so the web job cannot collect emulator-only tests; got: ${script}`,
  );
  assert.doesNotMatch(
    script,
    /--passWithNoTests/,
    "`test` must not be able to pass on an empty run",
  );
});

test("the exclude glob covers every rules test file on disk", () => {
  const script = PACKAGE_JSON?.scripts?.test ?? "";
  const match = script.match(/--exclude\s+"?([^"\s]+)"?/);
  assert.ok(match, "`test` must pass an --exclude glob");
  const glob = match[1];

  const rulesDir = path.join(REPO_ROOT, CLAIMED_RULES_DIR);
  const rulesFiles = readdirSync(rulesDir).filter((name) => /\.test\.tsx?$/.test(name));
  assert.ok(rulesFiles.length > 0, `${CLAIMED_RULES_DIR} must still contain rules tests`);

  // `tests/rules/**` covers `tests/rules/x.test.ts`: assert the glob's directory
  // prefix matches every real file, so a new rules file is covered automatically.
  const globPrefix = glob.replace(/\*+$/, "");
  for (const name of rulesFiles) {
    const rel = `${CLAIMED_RULES_DIR}/${name}`;
    assert.ok(
      rel.startsWith(globPrefix),
      `${rel} would still be collected by \`npm test\` (exclude glob: ${glob})`,
    );
  }
});

test("rules job is mandatory: no `if:`, no continue-on-error", () => {
  const job = document.jobs[RULES_JOB];
  assert.equal(
    job.if,
    undefined,
    "the rules job must not be conditional — a skipped job silently drops all rules coverage",
  );
  assert.equal(
    isUnsafeValue(job["continue-on-error"]),
    false,
    "the rules job must not set continue-on-error",
  );
  for (const step of rulesSteps) {
    assert.equal(
      step.if,
      undefined,
      `rules job step "${step.name || step.uses || step.run}" must not be conditional`,
    );
    assert.equal(
      isUnsafeValue(step["continue-on-error"]),
      false,
      `rules job step "${step.name || step.uses || step.run}" must not set continue-on-error`,
    );
  }
});

test("rules job boots a real Firestore emulator on JDK 21", () => {
  assert.ok(
    rulesSteps.some((step) => String(step.uses ?? "").startsWith("actions/setup-java@")),
    "rules job must set up a JDK (the emulator needs one)",
  );
  const javaSetup = rulesSteps.find((step) =>
    String(step.uses ?? "").startsWith("actions/setup-java@"),
  );
  assert.equal(
    javaSetup?.with?.["java-version"],
    "21",
    "the rules emulator is pinned to JDK 21, matching the lane",
  );

  const emulatorSteps = rulesRuns.filter((run) => /firebase\s+emulators:exec/.test(run));
  assert.equal(
    emulatorSteps.length,
    1,
    `the rules suite must be wrapped in exactly one \`firebase emulators:exec\`; saw ${emulatorSteps.length}`,
  );
  const invocation = emulatorSteps[0];
  assert.match(invocation, /--only\s+firestore\b/, "the emulator must be scoped to firestore");
  assert.match(
    invocation,
    /--project\s+\S+/,
    "the emulator must run against an explicit project id",
  );
  assert.doesNotMatch(invocation, /\bfirebase\s+deploy\b/, "the rules job must never deploy");
});

test("rules job runs the full suite: the directory, not a single file", () => {
  const invocation = rulesRuns.find((run) => /firebase\s+emulators:exec/.test(run));
  assert.ok(invocation, "rules job invocation not found");

  // The command must target the rules DIRECTORY, so newly added rules files are
  // covered without editing CI.
  assert.match(
    invocation,
    new RegExp(`(?:^|\\s)${CLAIMED_RULES_DIR.replace("/", "\\/")}(?![\\w./-])`),
    `the rules job must run the whole ${CLAIMED_RULES_DIR} directory so new rules files are covered`,
  );
  assert.doesNotMatch(
    invocation,
    new RegExp(`${CLAIMED_RULES_DIR.replace("/", "\\/")}\\/[\\w.$-]+\\.test\\.tsx?`),
    "the rules job must not be narrowed to a single rules file",
  );
  assert.doesNotMatch(invocation, /--passWithNoTests/, "an empty rules run must not look green");

  // Determinism: every rules file calls clearFirestore() in beforeEach, so
  // parallel files wipe each other's seeds. These flags are part of the gate.
  assert.match(invocation, /--fileParallelism=false/, "rules files must run sequentially");
  assert.match(invocation, /--hookTimeout=\d+/, "the emulator hook timeout must be explicit");
});

test("rules job tests the DEPLOYED rules: the mirror is hash-pinned to the backend's firestore.rules", () => {
  // The suite reads ./firestore.rules, a mirror of the rules the backend monorepo
  // deploys (its firebase.json). tests/rules/orders-security-r1 asserts
  // sha256(./firestore.rules) === sha256($CANDIDATE_RULES_PATH); with the variable
  // unset it compares the mirror with itself, which is how the mirror drifted 104
  // lines behind the deployed rules unnoticed (found 2026-11-29).
  // The backend repo is public, so the deployed rules are fetched from
  // raw.githubusercontent.com on main without any secret (curl -f fails closed).
  const fetchStep = rulesSteps.find((step) =>
    /raw\.githubusercontent\.com\/pandejesal\/Burgonomics\/main\/firestore\.rules/.test(
      String(step.run ?? ""),
    ),
  );
  assert.ok(fetchStep, "rules job must fetch the backend repository's firestore.rules from main");
  assert.match(String(fetchStep.run ?? ""), /curl\s+-[^\n]*f/, "the raw fetch must fail closed");
  assert.ok(
    !JSON.stringify(rulesSteps).includes("BACKEND_RULES_TOKEN"),
    "the public raw fetch must not require a token secret",
  );

  const emulator = rulesSteps.find((step) =>
    /firebase\s+emulators:exec/.test(String(step.run ?? "")),
  );
  assert.ok(emulator, "emulator step not found");
  assert.equal(
    String(emulator.env?.CANDIDATE_RULES_PATH ?? "").replace(/^\.\//, ""),
    "backend-rules/firestore.rules",
    "the emulator step must point CANDIDATE_RULES_PATH at the fetched backend firestore.rules",
  );
  assert.ok(
    rulesSteps.indexOf(fetchStep) < rulesSteps.indexOf(emulator),
    "the backend rules must be fetched before the suite runs",
  );
});

test("routing is total: excluded directory is exactly the rules job's target", () => {
  const script = PACKAGE_JSON?.scripts?.test ?? "";
  const excluded = (script.match(/--exclude\s+"?([^"\s]+)"?/)?.[1] ?? "").replace(/\*+$/, "");
  const invocation = rulesRuns.find((run) => /firebase\s+emulators:exec/.test(run)) ?? "";

  assert.equal(
    excluded.replace(/\/$/, ""),
    CLAIMED_RULES_DIR,
    `web excludes "${excluded}" but rules live in "${CLAIMED_RULES_DIR}" — coverage would fall in the gap`,
  );
  // `vitest run tests/rules` (no trailing slash) and `tests/rules/**` both name
  // the same directory; match on the path as a whole token.
  const coversDirectory = new RegExp(
    `(?:^|[\\s"'=:])${CLAIMED_RULES_DIR.replace("/", "\\/")}(?:\\/\\*\\*)?(?=[\\s"']|$)`,
  );
  assert.ok(
    coversDirectory.test(invocation) || /npm run test:?rules\b/.test(invocation),
    `rules job must cover ${CLAIMED_RULES_DIR} (directly or via the test:rules script); got: ${invocation}`,
  );

  // No other job may collect the rules suite: that is how the emulator-less
  // failure happened in the first place.
  for (const [name, job] of Object.entries(document.jobs)) {
    if (name === RULES_JOB) continue;
    const runs = runScripts(Array.isArray(job.steps) ? job.steps : []);
    for (const run of runs) {
      assert.doesNotMatch(
        run,
        new RegExp(`(?:^|[\\s"'=])${CLAIMED_RULES_DIR.replace("/", "\\/")}`),
        `job "${name}" must not run ${CLAIMED_RULES_DIR} — it has no emulator`,
      );
    }
  }
});
