/**
 * Static (pure) contract test for the Playwright browser-gate job in
 * .github/workflows/ci.yml -- no browser, no server, no installs.
 *
 * WHY THIS EXISTS
 * ---------------
 * tests/playwright/README.md and the specs promise that the sticky-scrollport
 * gate is mandatory in CI (it throws without UI_BASE_URL when CI or
 * UI_GATE_REQUIRED is set) and that ui-a11y-gestures throws in CI without a
 * target. No workflow ever ran them, so the promise was documentation only.
 * The `playwright` job now builds the staging artifact, serves it with
 * `vite preview`, and runs the served gate plus the three offline configs.
 *
 * This guard pins the wiring that makes those suites real gates: the required
 * env, the summary check that refuses an all-skipped run, the offline configs,
 * and the absence of any `if:` / `continue-on-error` / `|| true` escape hatch.
 *
 * Run: node --test tests/ci/customer-playwright-gate.workflow.test.mjs
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..");
const CI_REL = ".github/workflows/ci.yml";
const CI_TEXT = readFileSync(path.join(REPO_ROOT, CI_REL), "utf8").replace(/\r\n?/g, "\n");

/** The preview origin every served suite is pointed at. */
const UI_BASE_URL = "http://127.0.0.1:5194";
const JOB = "playwright";

/** Installed parser only (yaml, else js-yaml): never installs one. */
function loadYamlParser() {
  const req = createRequire(import.meta.url);
  const paths = [path.join(REPO_ROOT, "node_modules")];
  for (const name of ["yaml", "js-yaml"]) {
    try {
      const pkgPath = req.resolve(`${name}/package.json`, { paths }).split("\\").join("/");
      const pkgJson = JSON.parse(readFileSync(pkgPath, "utf8"));
      return { name: pkgJson.name, mod: req(name, { paths }) };
    } catch {
      /* next candidate */
    }
  }
  return null;
}

const parser = loadYamlParser();
assert.ok(parser, "a local YAML parser (yaml or js-yaml) must be resolvable -- no installs");
const document = parser.name === "yaml" ? parser.mod.parse(CI_TEXT) : parser.mod.load(CI_TEXT);
const job = document?.jobs?.[JOB];
const steps = Array.isArray(job?.steps) ? job.steps : [];
const stepRun = (step) => (typeof step?.run === "string" ? step.run.replace(/\r\n?/g, "\n") : "");
const runs = steps.map(stepRun).filter(Boolean);
const runMatching = (pattern) => runs.find((run) => pattern.test(run));
const stepMatching = (pattern) => steps.find((step) => pattern.test(stepRun(step)));

test("ci.yml parses and defines the Playwright job", () => {
  assert.ok(document && typeof document === "object", "ci.yml must parse to a mapping");
  assert.ok(job, `ci.yml must define the "${JOB}" job`);
  assert.ok(steps.length >= 8, `the job must keep its gates, saw ${steps.length} steps`);
  assert.equal(job.if, undefined, "the browser gates must not be conditional");
  assert.equal(job["continue-on-error"], undefined, "the job must not be soft-failed");
});

test("checkout drops the job token and Node comes from the pinned setup action", () => {
  const checkout = steps.find((step) => String(step.uses ?? "").startsWith("actions/checkout@"));
  assert.ok(checkout, "the job must check the repository out");
  assert.equal(
    checkout.with?.["persist-credentials"],
    false,
    "checkout must not persist the token",
  );
  assert.ok(
    steps.some((step) => String(step.uses ?? "").startsWith("actions/setup-node@")),
    "Node must come from actions/setup-node",
  );
});

test("installs with lifecycle scripts disabled, then installs Chromium", () => {
  const install = runs.indexOf("npm ci --ignore-scripts --legacy-peer-deps");
  assert.notEqual(
    install,
    -1,
    "npm ci must disable lifecycle scripts and use the lock's peer graph",
  );
  const browser = runs.findIndex((run) => /npx playwright install --with-deps chromium/.test(run));
  assert.notEqual(browser, -1, "the job must install the Chromium binary it runs on");
  assert.ok(install < browser, "dependencies must be installed before the browser");
});

test("builds the staging artifact and serves it before any browser test runs", () => {
  const buildStep = stepMatching(/^npm run build -- --mode staging$/);
  assert.ok(buildStep, "the job must build the staging web artifact");
  for (const key of [
    "VITE_FIREBASE_API_KEY",
    "VITE_FIREBASE_AUTH_DOMAIN",
    "VITE_FIREBASE_PROJECT_ID",
    "VITE_FIREBASE_STORAGE_BUCKET",
    "VITE_FIREBASE_MESSAGING_SENDER_ID",
    "VITE_FIREBASE_APP_ID",
  ]) {
    assert.ok(
      String(buildStep.env?.[key] ?? "").length > 0,
      `the served build needs a placeholder ${key}: firebase.ts fails closed without it`,
    );
  }

  const serveStep = stepMatching(/npm run preview -- --host 127\.0\.0\.1 --port 5194 --strictPort/);
  assert.ok(serveStep, "the job must serve the artifact on the pinned origin");
  const serve = stepRun(serveStep);
  assert.match(serve, /curl -fsS http:\/\/127\.0\.0\.1:5194\//, "the server must be probed");
  assert.match(serve, /seq 1 \d+/, "the probe must be bounded");
  assert.match(serve, /sleep 1/, "the probe must wait between attempts");
  assert.match(serve, /exit 1/, "an unreachable server must fail the job");
  assert.ok(
    steps.indexOf(buildStep) < steps.indexOf(serveStep),
    "the build must exist before it is served",
  );
});

test("runs the sticky typecheck and the served gate with the mandatory env", () => {
  assert.ok(
    runs.includes("npm run test:sticky:types"),
    "the sticky config/spec must be typechecked",
  );

  const gateStep = stepMatching(/npm run test:sticky --/);
  assert.ok(gateStep, "the served sticky gate must run");
  assert.equal(gateStep.env?.UI_BASE_URL, UI_BASE_URL, "the gate must target the served build");
  assert.equal(
    gateStep.env?.UI_GATE_REQUIRED,
    "1",
    "the gate must be required, never a local skip",
  );
  assert.equal(gateStep.env?.CI, "1", "the gate must run in CI mode");

  const gate = stepRun(gateStep);
  assert.match(gate, /--reporter=json/, "the gate must emit a machine-readable summary");
  assert.match(
    gate,
    /PLAYWRIGHT_JSON_OUTPUT_NAME=.*sticky-result\.json/,
    "the JSON reporter writes to PLAYWRIGHT_JSON_OUTPUT_NAME (there is no --outputFile CLI flag)",
  );
  assert.match(
    gate,
    /node scripts\/check-playwright-summary\.mjs/,
    "the summary must be checked: Playwright exits 0 on an all-skipped run",
  );
  assert.match(gate, /--min-expected=7/, "at least the seven always-running tests are required");
  assert.match(gate, /--allow-skip=/, "only documented skips may be allowed");
  assert.match(gate, /--allow-skip="short empty UI is SKIPPED"/, "the only allowed skip is pinned");

  const typesIndex = runs.indexOf("npm run test:sticky:types");
  assert.ok(typesIndex < runs.indexOf(gate), "the typecheck must gate before the browser run");
});

test("runs every offline Playwright config", () => {
  for (const config of [
    "playwright.directional-scroll.config.ts",
    "ui-a11y-gestures.config.ts",
    "playwright.appbutton.config.ts",
  ]) {
    assert.ok(
      runs.some((run) => run.includes(`-c tests/playwright/${config}`)),
      `${config} must run in CI`,
    );
  }
  // The installed binary is invoked directly: `npx` would fetch a package when
  // node_modules is incomplete, turning a broken install into a green run of a
  // different Playwright version.
  const configRuns = runs.filter((run) => run.includes("-c tests/playwright/"));
  assert.ok(configRuns.length >= 3, "every config invocation must be visible");
  for (const run of configRuns) {
    assert.match(run, /\.\/node_modules\/\.bin\/playwright test/, `use the local binary: ${run}`);
  }

  // ui-a11y-gestures.spec.ts throws when CI is set without UI_BASE_URL, so its
  // step must carry the target or the "offline" run is really a hard failure.
  const a11yStep = stepMatching(/-c tests\/playwright\/ui-a11y-gestures\.config\.ts/);
  assert.ok(a11yStep, "the gesture/a11y config must run");
  assert.equal(a11yStep.env?.UI_BASE_URL, UI_BASE_URL, "the served route block must have a target");
});

test("no step can turn a red browser gate green", () => {
  for (const step of steps) {
    const label = step.name || step.run || step.uses;
    assert.equal(step.if, undefined, `step "${label}" must not be conditional`);
    assert.equal(step["continue-on-error"], undefined, `step "${label}" must not be soft-failed`);
    const run = stepRun(step);
    assert.doesNotMatch(run, /\|\|\s*true/, `step "${label}" must not swallow failures`);
    assert.doesNotMatch(run, /\|\|\s*exit 0/, `step "${label}" must not swallow failures`);
    assert.doesNotMatch(run, /--grep\b/, `step "${label}" must not narrow the suite`);
    assert.doesNotMatch(
      run,
      /--pass-with-no-tests/,
      `step "${label}" must not pass on an empty run`,
    );
  }
});

test("the specs still promise what the workflow implements", () => {
  const sticky = readFileSync(
    path.join(REPO_ROOT, "tests/playwright/sticky-scrollport.spec.ts"),
    "utf8",
  );
  assert.match(sticky, /UI_BASE_URL is required for the sticky-scrollport gate/);
  assert.match(sticky, /UI_GATE_REQUIRED/);
  const a11y = readFileSync(
    path.join(REPO_ROOT, "tests/playwright/ui-a11y-gestures.spec.ts"),
    "utf8",
  );
  assert.match(a11y, /UI_BASE_URL is required in CI/);

  const readme = readFileSync(path.join(REPO_ROOT, "tests/playwright/README.md"), "utf8");
  assert.match(readme, /## CI wiring/, "the README must document the CI job");
  assert.ok(readme.includes(JOB), "the README must name the job that runs the suites");
  assert.ok(readme.includes("test:sticky"), "the README must name the sticky gate command");
});
