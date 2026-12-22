// validate-android-workflow.test.cjs — local static guard for the Android CI workflow.
//
// Charter: no build, no Gradle, no npm install, no network, no CI trigger, no
// credential read. This test READS .github/workflows/android-build.yml and
// .npmrc only, and builds synthetic fixtures (plain JS objects / YAML text) so
// the guards cannot rot into "permits everything". Nothing here executes a
// shell or a fixture command; hostile secret values are compared as data.
//
// Pinned policies:
//   A. RELEASE-SECRET PREFLIGHT
//      `${{ secrets.X }}` written straight into a `run:` block is substituted
//      before the shell starts, so a value containing quotes, `$(...)`,
//      backticks or newlines becomes script text and can rewrite the command.
//      GitHub's secure-use guidance is to pass secrets through an intermediate
//      `env:` mapping and quote the expansions. The preflight therefore
//      declares its five secrets only in env: and tests each with
//      `[ -z "${NAME:-}" ]`, failing closed with a field-name-only error. No
//      expression may appear in ANY run script in this workflow.
//      RELEASE_CERT_SHA256 (the artifact pin verify-release-cert.sh enforces)
//      additionally carries one exact 64-hex shape check, so a typo in that
//      secret fails in the first minute instead of after the whole release
//      build. The shape check reads the value through `printf '%s'`, strips
//      non-hex separators with `tr -cd '0-9a-fA-F'` (verify-release-cert.sh's
//      normalize(), so the compact and the colon-separated keytool forms are
//      both accepted) and matches `grep -Eq`, which prints nothing on a match
//      and nothing on a miss.
//   B. DETERMINISTIC NODE INSTALL
//      The job pins the exact Node patch '22.23.4' and the install step's whole
//      executable body is exactly `npm ci --ignore-scripts --legacy-peer-deps`,
//      after setup-node and before the web build. A command that merely appears
//      on one line of a longer, conditional or continue-on-error step is not a
//      determined tree, and package lifecycle hooks are blocked in CI.
//   C. MANUAL ONLY FOR THE SIGNED ARTIFACT
//      A production signing key exists for exactly one purpose: an explicit
//      release. `android-build.yml` therefore responds to `workflow_dispatch`
//      and nothing else — no push, no pull_request — because every extra trigger
//      spends the release keystore on an ordinary commit. That must not cost the
//      repository its native compile coverage: `.github/workflows/ci.yml` must
//      keep an unconditional Android job that builds the bundle in staging mode,
//      syncs Capacitor, assembles debug and runs the JVM unit tests
//      (`./gradlew testDebugUnitTest`). assembleDebug only compiles, so without
//      that last step `android/app/src/test/java` never executes and a Java
//      regression stays green. The two gates are separate on purpose; this file
//      asserts both sides so neither can be traded away.
//
// Run:  node --test scripts/validate-android-workflow.test.cjs
"use strict";

const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const WORKFLOW = path.join(ROOT, ".github", "workflows", "android-build.yml");
const COMPILE_WORKFLOW = path.join(ROOT, ".github", "workflows", "ci.yml");
const JOB = "build-android";
const COMPILE_JOB = "android";

let yaml;
try {
  yaml = require("js-yaml");
} catch {
  yaml = null;
}

function loadYaml(file) {
  assert.ok(yaml, "js-yaml not resolvable — cannot parse workflows statically");
  return yaml.load(fs.readFileSync(file, "utf8"));
}

function jobSteps(doc, jobName) {
  const job = doc && doc.jobs ? doc.jobs[jobName] : undefined;
  assert.ok(job, `job ${jobName} missing`);
  return Array.isArray(job.steps) ? job.steps : [];
}

function stepRun(step) {
  return step && typeof step.run === "string" ? step.run : "";
}

/** Non-empty, de-indented shell lines; shell comment lines dropped. */
function shellLines(run) {
  return String(run)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}

/**
 * `continue-on-error` is only safe when absent or the literal boolean false.
 * A string, a number or an expression is not a decision this guard can verify,
 * so it is rejected rather than assumed harmless.
 */
function unsafeFlag(value) {
  return value !== undefined && value !== false;
}

// ---------------------------------------------------------------------------
// A. Release-secret preflight
// ---------------------------------------------------------------------------

const REQUIRED_SECRETS = [
  "RELEASE_KEYSTORE_BASE64",
  "RELEASE_STORE_PASSWORD",
  "RELEASE_KEY_PASSWORD",
  "RELEASE_KEY_ALIAS",
  "RELEASE_CERT_SHA256",
];

/**
 * Secrets whose VALUE SHAPE is also checked by the preflight, and the exact
 * accepted line for each. RELEASE_CERT_SHA256 must be the 64-hex SHA-256 of the
 * release certificate: verify-release-cert.sh refuses to release an artifact
 * otherwise, so the shape is a signing-lane input, not a preference.
 */
const FORMAT_CHECKED_SECRETS = ["RELEASE_CERT_SHA256"];
const CERT_SHA256_PATTERN = "^[0-9a-fA-F]{64}$";
const CERT_SHA256_NORMALIZE = "tr -cd '0-9a-fA-F'";
const secretExpression = (name) => `\${{ secrets.${name} }}`;

/** Matches a shell reference to one variable, braced or bare, not a longer name. */
function variableRef(name) {
  return new RegExp(`\\$\\{${name}(?=[-:}])|\\$${name}(?![A-Za-z0-9_])`);
}

/**
 * One line in canonical form: trimmed, trailing `;` dropped, inner whitespace
 * collapsed. Indentation and the file's trailing semicolons are cosmetic.
 */
function normalizeShellLine(line) {
  return String(line)
    .trim()
    .replace(/[;\s]+$/, "")
    .replace(/\s+/g, " ");
}

/**
 * The accepted four-line fail-closed block for one secret, canonical form.
 * Exact lines, not a pattern: the check must be this `[ -z ... ]`, the error
 * must name the field, the exit must be a real `exit 1`, and `fi` must close it.
 */
function acceptedCheckBlock(name) {
  return [
    `if [ -z "\${${name}:-}" ]; then`,
    `echo "::error::${name} secret is empty or missing"`,
    "exit 1",
    "fi",
  ];
}

/**
 * The accepted value-shape guard for a FORMAT_CHECKED_SECRETS entry. Exact
 * lines again: the value is streamed through `printf '%s'` (never echoed by a
 * shell builtin that could interpret it), separators are stripped with the same
 * `tr -cd '0-9a-fA-F'` verify-release-cert.sh uses, and the result goes into
 * `grep -Eq`, which emits nothing on a match and nothing on a miss, so the
 * secret never reaches the log.
 */
function acceptedFormatBlock(name, pattern = CERT_SHA256_PATTERN) {
  return [
    `if ! printf '%s' "\${${name}:-}" | ${CERT_SHA256_NORMALIZE} | grep -Eq '${pattern}'; then`,
    `echo "::error::${name} must be a 64-hex SHA-256 fingerprint"`,
    "exit 1",
    "fi",
  ];
}

/**
 * Problems with the release-secret preflight step. Empty array means clean.
 * @param {object} job parsed job object
 * @returns {string[]}
 */
function inspectSecretPreflight(job) {
  const problems = [];
  const steps = Array.isArray(job && job.steps) ? job.steps : [];
  const preflights = steps.filter((step) => /preflight/i.test(String((step && step.name) || "")));
  if (preflights.length !== 1) {
    return [`expected exactly one release-secret preflight step, found ${preflights.length}`];
  }
  const step = preflights[0];
  const lines = shellLines(stepRun(step));
  if (lines.length === 0) problems.push("preflight step has no executable run script");
  const env = step.env && typeof step.env === "object" && !Array.isArray(step.env) ? step.env : {};

  for (const name of REQUIRED_SECRETS) {
    if (!Object.prototype.hasOwnProperty.call(env, name)) {
      problems.push(
        `env.${name} missing — the secret must be mapped through env:, not interpolated into run:`,
      );
    } else if (env[name] !== secretExpression(name)) {
      problems.push(
        `env.${name} must be exactly the ${name} secret expression (a literal or another secret is not the same value)`,
      );
    }
  }
  for (const [key, value] of Object.entries(env)) {
    if (REQUIRED_SECRETS.includes(key)) continue;
    if (typeof value === "string" && /\$\{\{\s*secrets\./.test(value)) {
      problems.push(`env.${key} maps an extra secret this step does not check`);
    }
  }

  // No GitHub expression may reach the script: it is expanded before the shell
  // parses, which is exactly the injection surface env: removes.
  const expressionLine = lines.find((line) => line.includes("${{"));
  if (expressionLine !== undefined) {
    problems.push(
      `run: script contains an unbounded expression (expanded before the shell; use env:): ${expressionLine}`,
    );
  }

  // The preflight must also actually run: a skipped or non-blocking gate checks
  // nothing. Only absent or the literal boolean false is verifiable.
  if (step.if !== undefined) {
    problems.push(
      `preflight step must not be conditional (if: ${JSON.stringify(step.if)}) — a skipped gate checks nothing`,
    );
  }
  if (unsafeFlag(step["continue-on-error"])) {
    problems.push(
      "preflight step must not set continue-on-error — a failing gate must fail the job",
    );
  }

  // Whole-body shape: exactly the accepted blocks, in order, nothing else.
  // Line-by-line inspection is what let `echo -z "..."` look like a guard and
  // `echo "exit 1"` look like an exit; an exact block comparison cannot be
  // satisfied by text that merely resembles the commands.
  const normalized = lines.map(normalizeShellLine);
  const expected = [
    ...REQUIRED_SECRETS.flatMap(acceptedCheckBlock),
    ...FORMAT_CHECKED_SECRETS.flatMap((name) => acceptedFormatBlock(name)),
  ];
  if (normalized.join("\n") !== expected.join("\n")) {
    const firstDiff = expected.findIndex((line, index) => normalized[index] !== line);
    const detail =
      firstDiff === -1
        ? `the body has ${normalized.length - expected.length} extra line(s) after the accepted checks: ${JSON.stringify(
            normalized.slice(expected.length),
          )}`
        : `first mismatch at line ${firstDiff + 1}: expected ${JSON.stringify(
            expected[firstDiff],
          )}, got ${JSON.stringify(normalized[firstDiff] ?? "(end of script)")}`;
    problems.push(
      `preflight body must be exactly the ${REQUIRED_SECRETS.length} quoted env checks and the ${FORMAT_CHECKED_SECRETS.length} shape guard (fail-closed); ${detail}`,
    );
  }

  for (const name of REQUIRED_SECRETS) {
    // A value may be read on the two guarded lines only: the quoted non-empty
    // check and, for a FORMAT_CHECKED_SECRETS entry, its shape guard.
    const allowed = new Set([acceptedCheckBlock(name)[0]]);
    if (FORMAT_CHECKED_SECRETS.includes(name)) {
      allowed.add(acceptedFormatBlock(name)[0]);
    }
    for (const line of normalized) {
      if (variableRef(name).test(line) && !allowed.has(line)) {
        problems.push(`${name} value is referenced outside the quoted check: ${line}`);
        break;
      }
    }

    const testIndex = normalized.findIndex((line) => line.includes(`\${${name}:-}`));
    if (testIndex === -1) {
      problems.push(`missing non-empty check "[ -z "\${${name}:-}" ]"`);
      continue;
    }
    if (normalized[testIndex] !== normalizeShellLine(acceptedCheckBlock(name)[0])) {
      problems.push(
        `${name} expansion must be quoted as "\${${name}:-}" (unquoted or :? is not accepted)`,
      );
    }
    const block = [];
    for (
      let index = testIndex;
      index < normalized.length && normalized[index] !== "fi";
      index += 1
    ) {
      block.push(normalized[index]);
    }
    if (!block.includes("exit 1")) {
      problems.push(
        `the ${name} check does not exit non-zero — an empty secret must fail the job closed`,
      );
    }
    const message = block.find((line) => line.startsWith('echo "::error::'));
    if (!message || !message.includes(name)) {
      problems.push(`the ${name} failure message must name the field, and only the field`);
    }
  }
  return problems;
}

/** Problems with every run block in the workflow (no expression may reach a shell). */
function inspectRunBlocks(doc) {
  const problems = [];
  for (const [jobName, job] of Object.entries((doc && doc.jobs) || {})) {
    for (const step of Array.isArray(job.steps) ? job.steps : []) {
      const bad = shellLines(stepRun(step)).find((line) => line.includes("${{"));
      if (bad !== undefined) {
        problems.push(
          `${jobName} / ${step.name || step.uses}: run: contains an unbounded expression: ${bad}`,
        );
      }
    }
  }
  return problems;
}

// --- fixtures: plain data, never executed ---

const expressionEnv = () =>
  Object.fromEntries(REQUIRED_SECRETS.map((name) => [name, secretExpression(name)]));

function preflightScript(names = REQUIRED_SECRETS, template = (name) => `"\${${name}:-}"`) {
  const checks = names.map(
    (name) =>
      `if [ -z ${template(name)} ]; then\n  echo "::error::${name} secret is empty or missing"\n  exit 1\nfi`,
  );
  // The shape guards are part of the accepted body; a fixture that omits them
  // is a DIFFERENT body and must fail the whole-body comparison.
  const shapes = FORMAT_CHECKED_SECRETS.map(
    (name) =>
      `if ! printf '%s' "\${${name}:-}" | ${CERT_SHA256_NORMALIZE} | grep -Eq '${CERT_SHA256_PATTERN}'; then\n  echo "::error::${name} must be a 64-hex SHA-256 fingerprint"\n  exit 1\nfi`,
  );
  return [...checks, ...shapes].join("\n");
}

function preflightJob({ env = expressionEnv(), run = preflightScript() } = {}) {
  const step = { name: "Preflight: Validate release secrets non-empty", run };
  if (env) step.env = env;
  return { steps: [step] };
}

const preflightProblems = (options) => inspectSecretPreflight(preflightJob(options)).join("\n");

// --- assertions against the real workflow ---

test("android-build.yml parses and keeps runner, Java/Gradle and artifact steps", () => {
  const doc = loadYaml(WORKFLOW);
  const job = doc.jobs[JOB];
  assert.ok(job, `${JOB} job missing`);
  assert.strictEqual(job["runs-on"], "ubuntu-latest");
  assert.strictEqual(
    job.environment,
    "android-release",
    "signed lane must use the android-release environment",
  );
  assert.match(
    String(job.if || ""),
    /vars\.ANDROID_RELEASE_ENABLED == 'true'/,
    "signed lane must be gated on the default-off release variable",
  );
  assert.match(
    String(job.if || ""),
    /github\.ref == format\('refs\/heads\/\{0\}', github\.event\.repository\.default_branch\)/,
    "signed lane must require the default branch",
  );
  assert.ok(
    !unsafeFlag(job["continue-on-error"]),
    "job-level continue-on-error would hide a failed job",
  );

  const raw = fs.readFileSync(WORKFLOW, "utf8");
  assert.ok(raw.includes("workflow_dispatch:"), "workflow_dispatch trigger removed");
  const firstStep = jobSteps(doc, JOB)[0];
  assert.match(
    String(firstStep?.name || ""),
    /Verify release enablement and default branch/,
    "exact-value enablement preflight must be the first step",
  );
  assert.match(String(firstStep?.run || ""), /"\$\{ENABLED_VAR:-\}" != "true"/);
  assert.match(String(firstStep?.run || ""), /"\$\{ACTUAL_REF\}" != "\$\{EXPECTED_REF:-\}"/);

  const steps = jobSteps(doc, JOB);
  const serialized = JSON.stringify(steps);
  assert.ok(serialized.includes("java-version"), "JDK setup removed");
  assert.ok(serialized.includes("gradle/actions/setup-gradle"), "Gradle setup removed");
  assert.ok(
    steps.some((step) => stepRun(step).includes("base64 -d")),
    "keystore decode step removed",
  );
  assert.ok(
    steps.some((step) => stepRun(step).includes("assembleRelease")),
    "Gradle assemble step removed",
  );
  for (const artifact of ["apk/release/app-release.apk", "bundle/release/app-release.aab"]) {
    assert.ok(raw.includes(artifact), `artifact path ${artifact} removed`);
  }
});

test("android: the release-secret preflight maps the five secrets through env and quotes expansions", () => {
  const doc = loadYaml(WORKFLOW);
  const problems = inspectSecretPreflight(doc.jobs[JOB]);
  assert.deepStrictEqual(problems, [], `preflight problems:\n  ${problems.join("\n  ")}`);
});

test("android: no run: block anywhere interpolates a GitHub expression", () => {
  const problems = inspectRunBlocks(loadYaml(WORKFLOW));
  assert.deepStrictEqual(
    problems,
    [],
    `expression-in-script problems:\n  ${problems.join("\n  ")}`,
  );
});

test("android: keystore decode and Gradle release steps still receive their secrets via env", () => {
  const steps = jobSteps(loadYaml(WORKFLOW), JOB);
  const decode = steps.find((step) => stepRun(step).includes("base64 -d"));
  assert.ok(decode, "keystore decode step missing");
  assert.strictEqual(
    (decode.env || {}).RELEASE_KEYSTORE_BASE64,
    secretExpression("RELEASE_KEYSTORE_BASE64"),
  );
  const gradle = steps.find((step) => stepRun(step).includes("assembleRelease"));
  assert.ok(gradle, "Gradle assemble step missing");
  for (const name of ["RELEASE_STORE_PASSWORD", "RELEASE_KEY_ALIAS", "RELEASE_KEY_PASSWORD"]) {
    assert.strictEqual(
      (gradle.env || {})[name],
      secretExpression(name),
      `${name} no longer reaches Gradle via env`,
    );
  }
});

// --- negative fixtures: the preflight guard must still reject real regressions ---

test("preflight guard: permits the accepted env-mapped form", () => {
  assert.deepStrictEqual(inspectSecretPreflight(preflightJob()), []);
});

test("preflight guard: rejects an inline secrets expression in run:", () => {
  const inline = REQUIRED_SECRETS.map(
    (name) =>
      `if [ -z "\${{ secrets.${name} }}" ]; then\n  echo "::error::${name} secret is empty or missing"\n  exit 1\nfi`,
  ).join("\n");
  const problems = preflightProblems({ env: null, run: inline });
  assert.match(
    problems,
    /env\.RELEASE_KEYSTORE_BASE64 missing/,
    "the inline form has no env mapping",
  );
  assert.match(
    problems,
    /run: script contains an unbounded expression/,
    "an expression in the script must be reported",
  );
});

test("preflight guard: rejects a missing, swapped, literal or extra env mapping", () => {
  const missing = expressionEnv();
  delete missing.RELEASE_KEY_ALIAS;
  assert.match(preflightProblems({ env: missing }), /env\.RELEASE_KEY_ALIAS missing/);

  const swapped = expressionEnv();
  swapped.RELEASE_KEY_PASSWORD = secretExpression("RELEASE_STORE_PASSWORD");
  assert.match(preflightProblems({ env: swapped }), /env\.RELEASE_KEY_PASSWORD must be exactly/);

  const literal = expressionEnv();
  literal.RELEASE_STORE_PASSWORD = "not-a-secret-expression";
  assert.match(preflightProblems({ env: literal }), /env\.RELEASE_STORE_PASSWORD must be exactly/);

  const extra = { ...expressionEnv(), UNCHECKED: secretExpression("SOME_OTHER_SECRET") };
  assert.match(preflightProblems({ env: extra }), /env\.UNCHECKED maps an extra secret/);

  assert.match(preflightProblems({ env: null }), /env\.RELEASE_KEYSTORE_BASE64 missing/);
});

test("preflight guard: rejects a missing, unquoted or non-failing non-empty check", () => {
  assert.match(
    preflightProblems({
      run: preflightScript(REQUIRED_SECRETS.filter((name) => name !== "RELEASE_KEY_PASSWORD")),
    }),
    /missing non-empty check .*RELEASE_KEY_PASSWORD/,
  );
  assert.match(
    preflightProblems({ run: preflightScript(REQUIRED_SECRETS, (name) => `\${${name}:-}`) }),
    /must be quoted as/,
    "an unquoted expansion must not satisfy the check",
  );
  assert.match(
    preflightProblems({
      run: preflightScript(REQUIRED_SECRETS).replace(/ {2}exit 1\n/g, '  echo "warn only"\n'),
    }),
    /does not exit non-zero/,
  );
  assert.match(
    preflightProblems({
      run: preflightScript(REQUIRED_SECRETS).replace(
        "::error::RELEASE_KEY_ALIAS secret",
        "::error::a secret",
      ),
    }),
    /failure message must name the field/,
  );
});

test("preflight guard: requires the RELEASE_CERT_SHA256 shape guard and keeps it silent", () => {
  // Positive control: the accepted body with the shape guard passes.
  assert.deepStrictEqual(inspectSecretPreflight(preflightJob()), []);

  // Dropping the shape guard leaves a body that only checks non-emptiness; the
  // pin would then be rejected by verify-release-cert.sh after the full build.
  const withoutShape = preflightScript().replace(
    `\nif ! printf '%s' "\${RELEASE_CERT_SHA256:-}" | ${CERT_SHA256_NORMALIZE} | grep -Eq '${CERT_SHA256_PATTERN}'; then\n  echo "::error::RELEASE_CERT_SHA256 must be a 64-hex SHA-256 fingerprint"\n  exit 1\nfi`,
    "",
  );
  assert.match(preflightProblems({ run: withoutShape }), /preflight body/);

  // A guard that accepts anything is not a guard.
  assert.match(
    preflightProblems({
      run: preflightScript().replace(CERT_SHA256_PATTERN, "^.*$"),
    }),
    /preflight body/,
  );

  // The value may only be read by printf|grep; echoing it would print a secret
  // fingerprint — and any other expansion is not the accepted shape check.
  assert.match(
    preflightProblems({
      run: `${preflightScript()}\necho "\${RELEASE_CERT_SHA256:-}"`,
    }),
    /RELEASE_CERT_SHA256 value is referenced outside/,
  );

  // The shape guard must still fail the job, not warn.
  assert.match(
    preflightProblems({
      run: preflightScript()
        .split("\n")
        .filter((line) => !/^ {2}exit 1$/.test(line))
        .join("\n"),
    }),
    /does not exit non-zero|preflight body/,
  );
});

test("preflight guard: accepts compact and colon-separated cert pins like verify-release-cert.sh", () => {
  // keytool/apksigner print "AA:BB:...", while a compact pin is the same value.
  // The preflight strips separators before the shape check, exactly as the
  // verifier's normalize() does, so both forms an operator may paste pass.
  const normalize = (value) =>
    String(value)
      .replace(/[^0-9a-fA-F]/g, "")
      .toLowerCase();
  const compact = "ab".repeat(32);
  const colonSeparated = compact.toUpperCase().match(/.{2}/g).join(":");
  assert.equal(colonSeparated.length, 95, "the colon form spans 95 characters");
  assert.equal(normalize(colonSeparated), compact);
  for (const [label, value] of [
    ["compact", compact],
    ["colon-separated", colonSeparated],
  ]) {
    assert.match(normalize(value), /^[0-9a-f]{64}$/, `${label} pin must satisfy the shape check`);
  }
  assert.doesNotMatch(normalize("ab:cd"), /^[0-9a-f]{64}$/, "a truncated pin must fail closed");

  // Both sides must share the normalization, or the preflight could accept a
  // value the verifier later rejects (or the reverse).
  const preflight = jobSteps(loadYaml(WORKFLOW), JOB).find((step) =>
    /preflight/i.test(String(step.name)),
  );
  assert.ok(preflight, "preflight step missing");
  assert.ok(
    stepRun(preflight).includes(CERT_SHA256_NORMALIZE),
    `the preflight must normalize with ${CERT_SHA256_NORMALIZE}`,
  );
  assert.ok(
    fs
      .readFileSync(path.join(ROOT, "scripts", "verify-release-cert.sh"), "utf8")
      .includes(CERT_SHA256_NORMALIZE),
    "verify-release-cert.sh must normalize the pin the same way",
  );
});

test("preflight guard: rejects logging or re-consuming a secret value outside the check", () => {
  assert.match(
    preflightProblems({ run: `${preflightScript()}\necho "$RELEASE_STORE_PASSWORD"` }),
    /RELEASE_STORE_PASSWORD value is referenced outside/,
  );
  assert.match(
    preflightProblems({
      run: `${preflightScript()}\nbase64 -d <<< "\${RELEASE_KEYSTORE_BASE64:-}"`,
    }),
    /RELEASE_KEYSTORE_BASE64 value is referenced outside/,
  );
});

test("preflight guard: keeps hostile synthetic values as data, never echo or execute them", () => {
  // A value that would break out of unquoted interpolation. It is compared as a
  // string only: no shell, no child process, no signing, no output.
  const hostile = "p@ss\"w'o$rd`id`; rm -rf / $(echo x)\nsecond line";
  const problems = preflightProblems({
    env: { ...expressionEnv(), RELEASE_STORE_PASSWORD: hostile },
  });
  assert.match(problems, /env\.RELEASE_STORE_PASSWORD must be exactly/);
  assert.ok(!problems.includes("rm -rf"), "the diagnostic must not echo a rejected value");
  assert.match(
    preflightProblems({ run: `${preflightScript()}\nprintf '%s' "\${RELEASE_STORE_PASSWORD:-}"` }),
    /RELEASE_STORE_PASSWORD value is referenced outside/,
  );
});

test("preflight guard: rejects a body that only disguises the accepted checks", () => {
  // Positive control: the accepted env-mapped body must still pass.
  assert.deepStrictEqual(inspectSecretPreflight(preflightJob()), []);

  const cases = [
    [
      "logging disguised as a check",
      `${preflightScript()}\necho -z "\${RELEASE_STORE_PASSWORD:-}"`,
      /referenced outside|preflight body/,
    ],
    [
      "echoed exit text is not an exit",
      preflightScript().replace(/exit 1/g, 'echo "exit 1"'),
      /does not exit non-zero|preflight body/,
    ],
    ["whole preflight skipped", `if false; then\n${preflightScript()}\nfi`, /preflight body/],
  ];
  for (const [label, run, expected] of cases) {
    const problems = preflightProblems({ run });
    assert.ok(problems.length > 0, `${label} must be rejected`);
    assert.match(problems, expected, label);
  }
});

test("preflight guard: rejects a conditional or continue-on-error preflight step", () => {
  assert.deepStrictEqual(inspectSecretPreflight(preflightJob()), [], "positive control");

  const cases = [
    ["conditional", { if: "false" }, /must not be conditional/],
    ["continue-on-error", { "continue-on-error": true }, /must not set continue-on-error/],
  ];
  for (const [label, extra, expected] of cases) {
    const job = preflightJob();
    Object.assign(job.steps[0], extra);
    assert.match(inspectSecretPreflight(job).join("\n"), expected, label);
  }
});

// ---------------------------------------------------------------------------
// B. Deterministic Node install
//
// `npm ci` installs package-lock.json as written and fails when it disagrees
// with package.json; it never updates the lock. `npm install` is allowed to
// reconcile and rewrite it, so the same commit can produce different trees on
// different days. `--legacy-peer-deps` stays because npm 10 needs it for this
// repo's peer graph and .npmrc sets it too. The install step is judged as a
// WHOLE block: a wrapper such as `if false; then … fi` or `set +e … exit 0`
// would otherwise hide the command from a line-by-line scan.
// ---------------------------------------------------------------------------

const PINNED_NODE_VERSION = "22.23.4";
const INSTALL_COMMAND = "npm ci --ignore-scripts --legacy-peer-deps";
const NPM_INSTALL_RE = /\bnpm\s+(ci|clean-install|install|i|install-test|add)\b/;

/**
 * Problems with the pinned toolchain and frozen install. Empty means clean.
 * @param {object} job parsed job object
 * @returns {string[]}
 */
function inspectNodeInstall(job) {
  const problems = [];
  const steps = Array.isArray(job && job.steps) ? job.steps : [];
  if (unsafeFlag(job && job["continue-on-error"])) {
    problems.push("job-level continue-on-error would let a failed install or build pass the job");
  }

  const setupIndexes = steps
    .map((step, index) =>
      String((step && step.uses) || "").startsWith("actions/setup-node@") ? index : -1,
    )
    .filter((index) => index !== -1);
  if (setupIndexes.length === 0) {
    problems.push("actions/setup-node step missing");
  } else if (setupIndexes.length > 1) {
    problems.push(
      `${setupIndexes.length} actions/setup-node steps — exactly one pinned toolchain is allowed`,
    );
  }
  if (setupIndexes.length >= 1) {
    const setup = steps[setupIndexes[0]] || {};
    const withBlock = setup.with && typeof setup.with === "object" ? setup.with : {};
    const version = withBlock["node-version"];
    if (typeof version !== "string" || version !== PINNED_NODE_VERSION) {
      problems.push(
        `node-version must be the quoted exact pin "${PINNED_NODE_VERSION}", got ${JSON.stringify(version)} (${typeof version})`,
      );
    }
    if (withBlock.cache !== "npm") problems.push('setup-node must keep cache: "npm"');
    if (setup.if !== undefined) problems.push("setup-node must not be conditional");
    if (unsafeFlag(setup["continue-on-error"]))
      problems.push("setup-node must not set continue-on-error");
  }

  const installIndexes = steps
    .map((step, index) => (NPM_INSTALL_RE.test(stepRun(step)) ? index : -1))
    .filter((index) => index !== -1);
  if (installIndexes.length === 0) {
    problems.push(`no "${INSTALL_COMMAND}" step`);
  } else if (installIndexes.length > 1) {
    problems.push(
      `${installIndexes.length} npm install steps — exactly one frozen install is allowed`,
    );
  }
  for (const index of installIndexes) {
    const step = steps[index] || {};
    if (stepRun(step).trim() !== INSTALL_COMMAND) {
      problems.push(
        `install step ${index} must be exactly "${INSTALL_COMMAND}" as its whole run block, got: ${JSON.stringify(stepRun(step).trim())}`,
      );
    }
    if (step.if !== undefined) problems.push(`install step ${index} must not be conditional (if:)`);
    if (unsafeFlag(step["continue-on-error"]))
      problems.push(`install step ${index} must not set continue-on-error`);
  }

  if (installIndexes.length === 1) {
    const installIndex = installIndexes[0];
    if (setupIndexes.length >= 1 && installIndex < setupIndexes[0]) {
      problems.push("install runs before the pinned Node setup");
    }
    const buildIndex = steps.findIndex(
      (step, index) => index !== installIndex && /npm\s+run\s+build:mobile/.test(stepRun(step)),
    );
    if (buildIndex !== -1 && installIndex > buildIndex) {
      problems.push("install must run before the web build / cap sync step");
    }
  }
  return problems;
}

/** Raw `node-version:` declaration values, quotes preserved, comments dropped. */
function nodeVersionDeclarations(text) {
  return text
    .split(/\r?\n/)
    .filter((line) => !/^\s*#/.test(line))
    .map((line) => line.trim())
    .map((line) => /^node-version:\s*(.*)$/.exec(line))
    .filter((match) => match !== null)
    .map((match) => match[1]);
}

test("android: setup-node pins the quoted exact Node patch and keeps the npm cache", () => {
  const raw = fs.readFileSync(WORKFLOW, "utf8");
  assert.deepStrictEqual(nodeVersionDeclarations(raw), [`'${PINNED_NODE_VERSION}'`]);
  const problems = inspectNodeInstall(loadYaml(WORKFLOW).jobs[JOB]);
  assert.deepStrictEqual(problems, [], `node/install problems:\n  ${problems.join("\n  ")}`);
});

test("android: .npmrc keeps legacy-peer-deps alongside the explicit flag", () => {
  const npmrc = fs.readFileSync(path.join(ROOT, ".npmrc"), "utf8");
  assert.match(npmrc, /^\s*legacy-peer-deps\s*=\s*true\s*$/m);
});

// --- fixtures: synthetic job objects, nothing executed ---

const nodeSetupStep = (version = PINNED_NODE_VERSION, extra = {}) => ({
  uses: "actions/setup-node@v4",
  with: { "node-version": version, cache: "npm" },
  ...extra,
});
const installStep = (run = INSTALL_COMMAND, extra = {}) => ({
  name: "Install Node Dependencies",
  run,
  ...extra,
});
const buildStep = () => ({
  name: "Build Web Bundle",
  run: "npm run build:mobile\nnpx cap sync android",
});

function androidJob({
  setup = [nodeSetupStep()],
  install = [installStep()],
  build = [buildStep()],
  job = {},
} = {}) {
  return { steps: [...setup, ...install, ...build], ...job };
}

const nodeProblems = (options) => inspectNodeInstall(androidJob(options)).join("\n");

test("install guard: permits the pinned fixture itself", () => {
  assert.deepStrictEqual(inspectNodeInstall(androidJob()), []);
});

test('install guard: rejects the pre-existing numeric Node 22 + "npm install" workflow', () => {
  const problems = nodeProblems({
    setup: [nodeSetupStep(22)],
    install: [installStep("npm install --legacy-peer-deps")],
  });
  assert.match(problems, /node-version must be the quoted exact pin/);
  assert.match(problems, /must be exactly "npm ci --ignore-scripts --legacy-peer-deps"/);
});

test("install guard: rejects floating or wrong Node versions", () => {
  for (const version of [22, 22.23, "22", "22.x", "^22.23.4", "22.22.2", "24.18.0", null]) {
    assert.match(
      nodeProblems({ setup: [nodeSetupStep(version)] }),
      /node-version/,
      JSON.stringify(version),
    );
  }
});

test("install guard: judges the WHOLE install block, not a line inside a wrapper", () => {
  const wrappers = [
    `if false; then\n${INSTALL_COMMAND}\nfi`,
    `set +e\n${INSTALL_COMMAND}\nexit 0`,
    `set -e\n${INSTALL_COMMAND}`,
    `${INSTALL_COMMAND} || true`,
    `${INSTALL_COMMAND}\nnpm install`,
  ];
  for (const run of wrappers) {
    assert.match(
      nodeProblems({ install: [installStep(run)] }),
      /must be exactly "npm ci --ignore-scripts --legacy-peer-deps" as its whole run block/,
      run,
    );
  }
});

test("install guard: rejects conditional or continue-on-error steps and job-level continue-on-error", () => {
  assert.match(
    nodeProblems({ install: [installStep(INSTALL_COMMAND, { if: "false" })] }),
    /must not be conditional/,
  );
  assert.match(
    nodeProblems({ install: [installStep(INSTALL_COMMAND, { "continue-on-error": true })] }),
    /install step .* must not set continue-on-error/,
  );
  assert.match(
    nodeProblems({ setup: [nodeSetupStep(PINNED_NODE_VERSION, { if: "false" })] }),
    /setup-node must not be conditional/,
  );
  assert.match(
    nodeProblems({ setup: [nodeSetupStep(PINNED_NODE_VERSION, { "continue-on-error": true })] }),
    /setup-node must not set continue-on-error/,
  );
  assert.match(nodeProblems({ job: { "continue-on-error": true } }), /job-level continue-on-error/);
  // Anything but the literal boolean false is not verifiable, so it is unsafe.
  for (const value of ["true", "${{ always() }}", 1, null]) {
    assert.match(
      nodeProblems({ job: { "continue-on-error": value } }),
      /job-level continue-on-error/,
      JSON.stringify(value),
    );
    assert.match(
      nodeProblems({ install: [installStep(INSTALL_COMMAND, { "continue-on-error": value })] }),
      /must not set continue-on-error/,
      JSON.stringify(value),
    );
  }
  // An explicit false stays allowed.
  assert.deepStrictEqual(
    inspectNodeInstall(androidJob({ job: { "continue-on-error": false } })),
    [],
  );
});

test("install guard: rejects a dropped flag, extra arguments, duplicates and wrong ordering", () => {
  assert.match(nodeProblems({ install: [installStep("npm ci")] }), /must be exactly/);
  assert.match(
    nodeProblems({ install: [installStep(`${INSTALL_COMMAND} --omit=dev`)] }),
    /must be exactly/,
  );
  assert.match(nodeProblems({ install: [installStep(), installStep()] }), /2 npm install steps/);
  assert.match(
    nodeProblems({ install: [], build: [buildStep(), installStep()] }),
    /install must run before the web build/,
  );
  assert.match(
    nodeProblems({ setup: [], install: [installStep(), nodeSetupStep()] }),
    /install runs before the pinned Node setup/,
  );
  assert.match(nodeProblems({ setup: [] }), /setup-node step missing/);
  assert.match(
    nodeProblems({ install: [] }),
    /no "npm ci --ignore-scripts --legacy-peer-deps" step/,
  );
});

test("install guard: rejects a bare setup-node version declaration outside setup-node", () => {
  // Raw-text scan: a second numeric `node-version:` anywhere in the file fails,
  // so a comment cannot vouch for a pin the runner never sees.
  assert.deepStrictEqual(nodeVersionDeclarations("          node-version: '22.23.4'"), [
    "'22.23.4'",
  ]);
  assert.deepStrictEqual(nodeVersionDeclarations("          # node-version: '22.23.4'"), []);
});

// ---------------------------------------------------------------------------
// C. Manual-only signed release, with compile coverage kept elsewhere
//
// Signing a production APK/AAB consumes the release keystore and produces an
// artifact someone could ship. That is a release decision a human makes, so the
// workflow answers only to `workflow_dispatch`. The obvious side effect of
// narrowing it is the loss of Android compile coverage on every PR — so the
// second half of this section pins that coverage in ci.yml, where it belongs.
// ---------------------------------------------------------------------------

const MANUAL_EVENT = "workflow_dispatch";
const AUTOMATIC_EVENTS = [
  "push",
  "pull_request",
  "pull_request_target",
  "schedule",
  "release",
  "merge_group",
];

/**
 * Automatic event declarations found by raw text scan of the top-level `on:`
 * block, comments excluded. The parse above proves intent; this proves the file
 * a runner reads says the same thing even if indentation or anchors confuse it.
 * @param {string} text workflow source
 * @returns {string[]} offending lines
 */
function rawTriggerLines(text) {
  const lines = String(text)
    .split(/\r?\n/)
    .filter((line) => !/^\s*#/.test(line));
  const start = lines.findIndex((line) => /^on\s*:/.test(line));
  if (start === -1) return ["on: block missing"];
  const pattern = new RegExp(`^(?:\\s*-\\s*|\\s+)(${AUTOMATIC_EVENTS.join("|")})\\b`);
  // Flow-style `on: [push, workflow_dispatch]` declares its events on the key
  // line itself, so that line is scanned before the indented block.
  const inline = (lines[start].replace(/^on\s*:/, "").match(/[A-Za-z_]+/g) || []).filter((name) =>
    AUTOMATIC_EVENTS.includes(name),
  );
  const block = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^[A-Za-z"]/.test(lines[index])) break; // next top-level key
    block.push(lines[index]);
  }
  const found = block.filter((line) => pattern.test(line));
  const names = found.map((line) => line.trim().replace(/^-\s*/, "").replace(/:.*$/, ""));
  return [...new Set([...inline, ...names])];
}

/** Event names declared by an `on:` string, list or mapping. */
function declaredEvents(document) {
  const on = document ? document.on : undefined;
  if (typeof on === "string") return [on];
  if (Array.isArray(on)) return on.map(String);
  if (on && typeof on === "object") return Object.keys(on);
  return [];
}

/**
 * Problems with the release workflow's trigger set. Empty means manual only.
 * @param {object} document parsed workflow
 * @returns {string[]}
 */
function inspectManualReleaseTriggers(document) {
  const events = declaredEvents(document);
  if (events.length === 0) return ["workflow declares no trigger at all"];
  const problems = [];
  if (!events.includes(MANUAL_EVENT)) {
    problems.push(`signed release workflow must keep the ${MANUAL_EVENT} trigger`);
  }
  for (const event of events) {
    if (event === MANUAL_EVENT) continue;
    problems.push(
      `signed release workflow runs on "${event}" — production signing must be an explicit manual release, not an automatic side effect`,
    );
  }
  return problems;
}

/**
 * Problems with the independent Android compile job in ci.yml. Empty means the
 * PR-time native compile coverage is intact and needs no production input.
 * `assembleDebug` compiles without running the sources under
 * android/app/src/test/java, so `testDebugUnitTest` is a separate requirement:
 * its absence is exactly how a Java regression reaches main.
 * @param {object} document parsed workflow
 * @returns {string[]}
 */
function inspectCompileCoverage(document) {
  const job = document && document.jobs ? document.jobs[COMPILE_JOB] : undefined;
  if (!job)
    return [
      `Android compile job "${COMPILE_JOB}" missing from ci.yml — native coverage would silently disappear`,
    ];

  const problems = [];
  if (job.if !== undefined)
    problems.push("Android compile job must not be conditional — a skipped job compiles nothing");
  if (unsafeFlag(job["continue-on-error"]))
    problems.push("Android compile job must not set continue-on-error");

  // A job-level flag is not the only way to hide a red test: a single step may
  // carry its own continue-on-error, which turns a failed assertion into a green
  // job that only mentions the failure in the log.
  for (const step of Array.isArray(job.steps) ? job.steps : []) {
    if (unsafeFlag(step && step["continue-on-error"])) {
      problems.push(
        `Android compile job step "${step.run || step.name || step.uses}" must not set continue-on-error — a hidden failure is not coverage`,
      );
    }
  }

  const runBlocks = (Array.isArray(job.steps) ? job.steps : []).map(stepRun);
  const requirements = [
    [/npm\s+run\s+build:mobile\b/, /--mode\s+staging/, "staging mobile bundle build"],
    [/\bcap\s+sync\s+android\b/, null, "Capacitor Android sync"],
    [/\bgradlew\s+assembleDebug\b/, null, "Gradle assembleDebug"],
    // assembleDebug only compiles: android/app/src/test/java never runs, so a
    // Java regression passes CI. The unit-test task must stay pinned here.
    [/\bgradlew\s+testDebugUnitTest\b/, null, "Gradle testDebugUnitTest (JVM unit tests)"],
  ];
  for (const [pattern, extra, label] of requirements) {
    const found = runBlocks.some((run) => pattern.test(run) && (extra === null || extra.test(run)));
    if (!found) problems.push(`Android compile job no longer performs the ${label}`);
  }

  // A compile check must not need a production secret or the production
  // configuration helper; that is precisely what made it unrunnable.
  const serialized = JSON.stringify(job);
  for (const forbidden of ["MOBILE_PRODUCTION_ENV", "prepare-native-config"]) {
    if (serialized.includes(forbidden)) {
      problems.push(
        `Android compile job references ${forbidden} — the ordinary compile check must not require production input`,
      );
    }
  }
  return problems;
}

/** Problems with the signed job's production input path. Empty means intact. */
function inspectProductionInput(document) {
  const job = document && document.jobs ? document.jobs[JOB] : undefined;
  if (!job) return [`job ${JOB} missing`];
  const problems = [];
  const steps = Array.isArray(job.steps) ? job.steps : [];
  const prepare = steps.find((step) => stepRun(step).includes("prepare-native-config.mjs"));
  if (!prepare) {
    return [
      "production configuration step (prepare-native-config.mjs) removed from the signed job",
    ];
  }
  const env = prepare.env && typeof prepare.env === "object" ? prepare.env : {};
  if (env.MOBILE_PRODUCTION_ENV !== secretExpression("MOBILE_PRODUCTION_ENV")) {
    problems.push(
      "the production configuration step must still receive MOBILE_PRODUCTION_ENV through env:",
    );
  }
  return problems;
}

test("android-build.yml is manual-only: no push, no pull_request, nothing but workflow_dispatch", () => {
  const doc = loadYaml(WORKFLOW);
  assert.deepStrictEqual(
    declaredEvents(doc),
    [MANUAL_EVENT],
    "the signed release workflow must declare exactly one trigger",
  );
  const problems = inspectManualReleaseTriggers(doc);
  assert.deepStrictEqual(problems, [], `trigger problems:\n  ${problems.join("\n  ")}`);

  // Raw text too: a commented-out `push:` block must not read as a trigger, and
  // a live one must not survive behind a YAML construct the parse flattens.
  const automatic = rawTriggerLines(fs.readFileSync(WORKFLOW, "utf8"));
  assert.deepStrictEqual(
    automatic,
    [],
    `automatic trigger still declared in the on: block: ${automatic.join(", ")}`,
  );
});

test("android: signed releases queue with cancel-in-progress: false and queue: max", () => {
  const doc = loadYaml(WORKFLOW);
  const concurrency = doc.concurrency;
  assert.ok(concurrency, "android-build.yml must declare a concurrency group");
  assert.strictEqual(concurrency.group, "android-release", "concurrency group must match the lane");
  assert.strictEqual(
    concurrency["cancel-in-progress"],
    false,
    "a second signed release must queue, never cancel an in-progress signing run",
  );
  assert.strictEqual(
    concurrency.queue,
    "max",
    "concurrency must keep queue: max so dispatches are queued rather than dropped",
  );
});

test("android: the signed job keeps its production configuration input", () => {
  const problems = inspectProductionInput(loadYaml(WORKFLOW));
  assert.deepStrictEqual(problems, [], `production input problems:\n  ${problems.join("\n  ")}`);
});

test("ci.yml keeps an unconditional Android compile job that needs no production input", () => {
  const problems = inspectCompileCoverage(loadYaml(COMPILE_WORKFLOW));
  assert.deepStrictEqual(problems, [], `compile coverage problems:\n  ${problems.join("\n  ")}`);
});

// --- negative fixtures: the C guards must reject real regressions too ---

test("trigger guard: permits manual-only and rejects every automatic trigger", () => {
  assert.deepStrictEqual(inspectManualReleaseTriggers({ on: { [MANUAL_EVENT]: null } }), []);
  assert.deepStrictEqual(inspectManualReleaseTriggers({ on: MANUAL_EVENT }), []);
  assert.deepStrictEqual(inspectManualReleaseTriggers({ on: [MANUAL_EVENT] }), []);

  for (const event of ["push", "pull_request", "pull_request_target", "schedule", "release"]) {
    const problems = inspectManualReleaseTriggers({
      on: { [MANUAL_EVENT]: null, [event]: null },
    }).join("\n");
    assert.match(problems, new RegExp(`runs on "${event}"`), event);
  }
  assert.match(inspectManualReleaseTriggers({}).join("\n"), /no trigger/);
  assert.match(
    inspectManualReleaseTriggers({ on: { push: null } }).join("\n"),
    /keep the workflow_dispatch trigger/,
  );
});

test("trigger guard: the raw scan sees a live automatic trigger and ignores commented ones", () => {
  assert.deepStrictEqual(
    rawTriggerLines("on:\n  workflow_dispatch:\nenv:\n  TEAM_ID: x\njobs:\n  a:\n"),
    [],
    "the real manual-only shape must scan clean",
  );
  assert.deepStrictEqual(
    rawTriggerLines("on:\n  push:\n    branches: [main]\n  workflow_dispatch:\n"),
    ["push"],
  );
  assert.deepStrictEqual(rawTriggerLines("on: [push, workflow_dispatch]"), ["push"]);
  assert.deepStrictEqual(
    rawTriggerLines("on:\n  # push:\n  workflow_dispatch:\n"),
    [],
    "a commented trigger is not a trigger",
  );
  assert.deepStrictEqual(rawTriggerLines("on:\n  pull_request:\n  schedule:\n"), [
    "pull_request",
    "schedule",
  ]);
});

test("compile guard: rejects a missing, gated or production-dependent Android job", () => {
  const healthy = () => ({
    jobs: {
      [COMPILE_JOB]: {
        steps: [
          { run: "npm run build:mobile -- --mode staging" },
          { run: "npx cap sync android" },
          { run: "./gradlew assembleDebug" },
          { run: "./gradlew testDebugUnitTest --stacktrace" },
        ],
      },
    },
  });
  assert.deepStrictEqual(inspectCompileCoverage(healthy()), [], "positive control");

  assert.match(
    inspectCompileCoverage({ jobs: {} }).join("\n"),
    /native coverage would silently disappear/,
  );

  const conditional = healthy();
  conditional.jobs[COMPILE_JOB].if = "false";
  assert.match(inspectCompileCoverage(conditional).join("\n"), /must not be conditional/);

  const skipped = healthy();
  skipped.jobs[COMPILE_JOB]["continue-on-error"] = "true";
  assert.match(inspectCompileCoverage(skipped).join("\n"), /must not set continue-on-error/);

  // A per-step flag hides a red assertion just as effectively as a job-level one.
  const hiddenTestFailure = healthy();
  hiddenTestFailure.jobs[COMPILE_JOB].steps[3]["continue-on-error"] = true;
  assert.match(
    inspectCompileCoverage(hiddenTestFailure).join("\n"),
    /must not set continue-on-error/,
  );

  const prodSecret = healthy();
  prodSecret.jobs[COMPILE_JOB].steps[0].env = {
    MOBILE_PRODUCTION_ENV: "${{ secrets.MOBILE_PRODUCTION_ENV }}",
  };
  assert.match(inspectCompileCoverage(prodSecret).join("\n"), /references MOBILE_PRODUCTION_ENV/);

  const prodHelper = healthy();
  prodHelper.jobs[COMPILE_JOB].steps.unshift({
    run: "node scripts/prepare-native-config.mjs android",
  });
  assert.match(inspectCompileCoverage(prodHelper).join("\n"), /references prepare-native-config/);

  const cases = [
    ["staging mobile bundle", "npm run build:mobile"],
    ["Capacitor Android sync", "npx cap sync android"],
    ["Gradle assembleDebug", "./gradlew assembleDebug"],
    ["Gradle testDebugUnitTest", "./gradlew testDebugUnitTest"],
  ];
  for (const [label, command] of cases) {
    const dropped = healthy();
    dropped.jobs[COMPILE_JOB].steps = dropped.jobs[COMPILE_JOB].steps.filter(
      (step) => !step.run.includes(command),
    );
    assert.match(inspectCompileCoverage(dropped).join("\n"), new RegExp(label), label);
  }

  // A debug build without --mode staging still compiles, but it is not the
  // command this repository proved; requiring the flag keeps one shape.
  const noMode = healthy();
  noMode.jobs[COMPILE_JOB].steps[0].run = "npm run build:mobile";
  assert.match(inspectCompileCoverage(noMode).join("\n"), /staging mobile bundle/);
});

test("production input guard: rejects a removed or env-less production configuration step", () => {
  assert.deepStrictEqual(
    inspectProductionInput(loadYaml(WORKFLOW)),
    [],
    "the real workflow must pass",
  );

  const withoutStep = { jobs: { [JOB]: { steps: [{ run: "./gradlew assembleRelease" }] } } };
  assert.match(
    inspectProductionInput(withoutStep).join("\n"),
    /prepare-native-config\.mjs\) removed/,
  );

  const withoutEnv = {
    jobs: { [JOB]: { steps: [{ run: "node scripts/prepare-native-config.mjs android" }] } },
  };
  assert.match(
    inspectProductionInput(withoutEnv).join("\n"),
    /must still receive MOBILE_PRODUCTION_ENV/,
  );
});

// ---------------------------------------------------------------------------
// D. Deterministic version bump + cert pin + release gates (2026-12-16)
// ---------------------------------------------------------------------------

test("android: deterministic version bump runs before signing, inputs via env", () => {
  const doc = loadYaml(WORKFLOW);
  const steps = jobSteps(doc, JOB);
  const bumpIndex = steps.findIndex((s) => stepRun(s).includes("bump-release-version.mjs android"));
  assert.ok(bumpIndex !== -1, "bump-release-version.mjs android step missing");
  const gradleIndex = steps.findIndex((s) => stepRun(s).includes("assembleRelease"));
  assert.ok(bumpIndex < gradleIndex, "version bump must run before the Gradle release build");
  const bump = steps[bumpIndex];
  assert.strictEqual((bump.env || {}).RELEASE_VERSION_CODE, "${{ inputs.version_code }}");
  assert.strictEqual((bump.env || {}).RELEASE_VERSION_OFFSET, "${{ inputs.version_offset }}");
  assert.ok(
    fs.existsSync(path.join(ROOT, "scripts", "bump-release-version.mjs")),
    "bump script missing",
  );
  const on = doc.on && doc.on.workflow_dispatch;
  assert.ok(on && on.inputs && on.inputs.version_code, "version_code dispatch input missing");
});

test("android: release-tooling gate runs before keystore decode, job is time-bounded", () => {
  const doc = loadYaml(WORKFLOW);
  const job = doc.jobs[JOB];
  assert.strictEqual(job["timeout-minutes"], 45, "signed job must keep a 45m timeout");
  const steps = jobSteps(doc, JOB);
  const gateIndex = steps.findIndex((s) => stepRun(s).includes('node --test "scripts/*.test.cjs"'));
  const decodeIndex = steps.findIndex((s) => stepRun(s).includes("base64 -d"));
  assert.ok(
    gateIndex !== -1 && gateIndex < decodeIndex,
    "release-tooling gate must precede keystore decode",
  );
  assert.ok(
    stepRun(steps[gateIndex]).includes("python3 -m unittest discover"),
    "python guards must be part of the gate",
  );
});

test("android: RELEASE_CERT_SHA256 reaches Gradle and artifacts are verified before upload", () => {
  const doc = loadYaml(WORKFLOW);
  const steps = jobSteps(doc, JOB);
  const gradle = steps.find((s) => stepRun(s).includes("assembleRelease"));
  assert.strictEqual(
    (gradle.env || {}).RELEASE_CERT_SHA256,
    secretExpression("RELEASE_CERT_SHA256"),
    "Gradle step must receive RELEASE_CERT_SHA256 via env",
  );
  const verifyIndex = steps.findIndex((s) => stepRun(s).includes("verify-release-cert.sh"));
  const uploadIndex = steps.findIndex((s) => String(s.uses || "").includes("upload-artifact"));
  assert.ok(
    verifyIndex !== -1 && verifyIndex < uploadIndex,
    "cert verification must precede artifact upload",
  );
  const verifyRun = stepRun(steps[verifyIndex]);
  assert.ok(
    verifyRun.includes("app-release.apk") && verifyRun.includes("app-release.aab"),
    "both artifacts must be verified",
  );
  assert.ok(
    fs.existsSync(path.join(ROOT, "scripts", "verify-release-cert.sh")),
    "verify script missing",
  );
});

test("ci.yml android job chmods gradlew before assembling (fresh checkout)", () => {
  const raw = fs.readFileSync(COMPILE_WORKFLOW, "utf8");
  const chmodAt = raw.indexOf("chmod +x gradlew");
  const assembleAt = raw.indexOf("./gradlew assembleDebug");
  assert.ok(
    chmodAt !== -1 && assembleAt !== -1 && chmodAt < assembleAt,
    "chmod +x gradlew must precede assembleDebug",
  );
  assert.ok(
    raw.includes("python3 -m unittest discover"),
    "python unittest step missing from web job",
  );
});
