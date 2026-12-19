// validate-capacitor-webdir.test.cjs — static guard: the folder Capacitor
// packages is the folder the mobile build writes.
//
// Charter: no build, no Gradle, no emulator, no npm install, no network, no
// credential read. This test reads tracked text files and compares literals.
//
// Why this exists (release-path audit, 2026-12-03): `capacitor.config.ts` ships
// `webDir: "dist/mobile"` while the web build writes `dist`. When the two
// disagree, `npx cap sync` either fails closed on a missing directory or copies
// a folder no step regenerated — the store binary then packages stale or empty
// assets. Nothing asserted the pair: `validate-android-workflow.test.cjs` and
// `validate-ios-workflow.test.cjs` prove only that *a* build step precedes
// `cap sync`, not that the step writes the directory Capacitor reads.
//
// Run:  node --test scripts/validate-capacitor-webdir.test.cjs
"use strict";

const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const WORKFLOW_DIR = path.join(ROOT, ".github", "workflows");

const CAPACITOR_CONFIG = "capacitor.config.ts";
const MOBILE_VITE_CONFIG = "vite.mobile.config.ts";
const WEB_VITE_CONFIG = "vite.config.ts";

function read(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8").replace(/\r\n?/g, "\n");
}

/** Drops whole-line comments so prose can never satisfy a value assertion. */
function withoutLineComments(source) {
  return source
    .split("\n")
    .filter((line) => !/^\s*(?:\/\/|#)/.test(line))
    .join("\n");
}

/**
 * First `key: "<value>"` literal in a source file. Fails closed when the key is
 * absent or computed: a value that is not a plain literal cannot be verified
 * statically, and skipping the check is how a mismatch stays invisible.
 */
function stringLiteral(source, key, file) {
  const match = withoutLineComments(source).match(
    new RegExp(`(?:^|[^\\w])${key}\\s*:\\s*"([^"]*)"`, "m"),
  );
  assert.ok(match, `${file} must set ${key} to a plain string literal ("...")`);
  return match[1];
}

const webDir = stringLiteral(read(CAPACITOR_CONFIG), "webDir", CAPACITOR_CONFIG);
const mobileOutDir = stringLiteral(read(MOBILE_VITE_CONFIG), "outDir", MOBILE_VITE_CONFIG);
const webOutDir = stringLiteral(read(WEB_VITE_CONFIG), "outDir", WEB_VITE_CONFIG);
const scripts = JSON.parse(read("package.json")).scripts;

test("capacitor webDir is the directory the mobile build writes", () => {
  assert.equal(
    webDir,
    mobileOutDir,
    `${CAPACITOR_CONFIG} webDir "${webDir}" must equal ${MOBILE_VITE_CONFIG} outDir "${mobileOutDir}"`,
  );
});

test("webDir is a plain repo-relative path (never absolute, never escaping the repo)", () => {
  assert.ok(webDir.length > 0, "webDir must not be empty");
  assert.ok(!path.isAbsolute(webDir), `webDir "${webDir}" must be repo-relative`);
  assert.ok(
    !webDir.split(/[\\/]/).includes(".."),
    `webDir "${webDir}" must not traverse out of the repo`,
  );
});

test("the web build never emits into the folder Capacitor packages", () => {
  // The web bundle is built with `import.meta.env.IS_CAPACITOR_BUILD = "false"`
  // and the mobile bundle with "true"; packaging one in place of the other is a
  // silent behaviour change, not a location detail. `dist/mobile` sits UNDER the
  // web `dist`, and vite.config.ts sets outDir "dist" with emptyOutDir true, so
  // a web build DELETES dist/mobile. That is why every cap:sync script and CI
  // lane rebuilds the mobile bundle first (pinned below): a stale mobile bundle
  // must never be what gets packaged. The reverse -- the web build writing into
  // webDir -- must never be possible either.
  assert.match(
    withoutLineComments(read(WEB_VITE_CONFIG)),
    /emptyOutDir\s*:\s*true/,
    `${WEB_VITE_CONFIG} must keep emptyOutDir true: the rebuild-before-sync rule below rests on the web build deleting ${webDir}`,
  );
  assert.notEqual(
    webOutDir,
    webDir,
    `the web build outDir "${webOutDir}" must differ from the Capacitor webDir "${webDir}"`,
  );
  assert.ok(
    !`${webOutDir}/`.startsWith(`${webDir}/`),
    `the web build outDir "${webOutDir}" must not be inside the Capacitor webDir "${webDir}"`,
  );

  // ...and the reverse containment must hold: webDir stays UNDER the web
  // build's outDir. The deletion rationale above is only true while that is
  // so; if the mobile outDir ever moved outside `dist`, a web build would stop
  // clearing a stale mobile bundle and this guard would silently permit it.
  const normalize = (value) => value.replace(/\\/g, "/").replace(/\/+$/, "");
  const isUnder = (candidate, root) => `${normalize(candidate)}/`.startsWith(`${normalize(root)}/`);
  assert.ok(
    isUnder(webDir, webOutDir),
    `the Capacitor webDir "${webDir}" must stay under the web build outDir "${webOutDir}"`,
  );
  // Logic proof: a nested webDir passes, a sibling one fails.
  assert.ok(isUnder("dist/mobile", "dist"), "dist/mobile is under dist");
  assert.ok(!isUnder("mobile", "dist"), "a webDir outside the web outDir must fail the check");
});

test("build:mobile is the script that writes webDir, and the web build is not", () => {
  const mobile = scripts["build:mobile"];
  assert.ok(mobile, 'package.json must keep a "build:mobile" script');
  assert.match(
    mobile,
    /vite\s+build\b[^&|]*--config\s+vite\.mobile\.config\.ts/,
    `"build:mobile" must build through ${MOBILE_VITE_CONFIG}, got: ${mobile}`,
  );
  const web = scripts.build;
  assert.ok(web, 'package.json must keep a "build" script');
  assert.doesNotMatch(
    web,
    /vite\.mobile\.config\.ts/,
    `the web "build" script must not use ${MOBILE_VITE_CONFIG}, got: ${web}`,
  );
  // `npm run build:mobile` runs this hook first; it renders the legal pages and
  // the Apple association file into public/, which Vite then copies into
  // webDir. Without it the packaged bundle silently loses those files.
  assert.ok(
    scripts["prebuild:mobile"],
    'package.json must keep a "prebuild:mobile" hook for the mobile bundle',
  );
});

test('every "cap:sync" npm script builds the mobile bundle first', () => {
  const syncScripts = Object.entries(scripts).filter(([name]) => name.startsWith("cap:sync"));
  assert.ok(syncScripts.length > 0, 'package.json must keep "cap:sync" scripts');
  for (const [name, command] of syncScripts) {
    const buildAt = command.indexOf("npm run build:mobile");
    const syncAt = command.indexOf("cap sync");
    assert.ok(buildAt >= 0, `"${name}" must run "npm run build:mobile", got: ${command}`);
    assert.ok(
      syncAt > buildAt,
      `"${name}" must build the mobile bundle BEFORE "cap sync", got: ${command}`,
    );
  }
});

test('every CI workflow that runs "cap sync" builds the mobile bundle first', () => {
  const workflows = fs.readdirSync(WORKFLOW_DIR).filter((file) => /\.ya?ml$/.test(file));
  assert.ok(workflows.length > 0, "no workflow files found to check");
  const checked = [];
  for (const file of workflows) {
    const code = withoutLineComments(read(path.join(".github", "workflows", file)));
    const syncAt = code.indexOf("cap sync");
    if (syncAt < 0) continue;
    checked.push(file);
    const buildAt = code.indexOf("npm run build:mobile");
    assert.ok(
      buildAt >= 0,
      `${file} runs "cap sync" but never "npm run build:mobile" — it would package nothing`,
    );
    assert.ok(buildAt < syncAt, `${file} must run "npm run build:mobile" before "cap sync"`);
  }
  assert.ok(
    checked.length > 0,
    'no workflow runs "cap sync"; the packaging lanes are missing or renamed',
  );
});

test("the mobile bundle output is gitignored, so a stale copy can never be committed", () => {
  // A tracked dist/mobile would let a checkout package bundles nobody rebuilt.
  const ignored = read(".gitignore")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  assert.ok(
    ignored.includes(`${webDir}/`) || ignored.includes(webDir) || ignored.includes("dist"),
    `.gitignore must ignore "${webDir}" (or its "dist" parent)`,
  );
});
