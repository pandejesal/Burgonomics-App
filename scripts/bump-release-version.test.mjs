import { test } from "node:test";
import assert from "node:assert/strict";
import {
  resolveCandidate,
  parseVersionProperties,
  bumpVersionProperties,
  bumpPbxproj,
  bumpAndroid,
  bumpIos,
  bumpPackageJson,
  bumpPackageLock,
  bumpAppConstants,
  bumpEnvExample,
  bumpVitestSetup,
  bumpEnvTs,
} from "./bump-release-version.mjs";

test("deterministic candidate is committed + 1 + offset", () => {
  assert.equal(resolveCandidate(1), 2);
  assert.equal(resolveCandidate(1, { offset: 0 }), 2);
  assert.equal(resolveCandidate(41, { offset: 3 }), 45);
});

test("explicit candidate must strictly increase the committed value", () => {
  assert.equal(resolveCandidate(7, { explicit: "9" }), 9);
  assert.throws(() => resolveCandidate(7, { explicit: "7" }), /duplicate or backwards/);
  assert.throws(() => resolveCandidate(7, { explicit: "3" }), /duplicate or backwards/);
  assert.throws(() => resolveCandidate(7, { explicit: "x" }), /RELEASE_VERSION_CODE/);
});

test("negative or fractional offsets are refused", () => {
  assert.throws(() => resolveCandidate(1, { offset: -1 }), /non-negative/);
  assert.throws(() => resolveCandidate(1, { offset: 1.5 }), /non-negative/);
});

test("android bump rewrites version.properties in place", () => {
  const text = "# comment\nVERSION_CODE=3\nVERSION_NAME=1.2.3\n";
  const props = parseVersionProperties(text);
  assert.equal(props.VERSION_CODE, "3");
  const out = bumpVersionProperties(text, { code: 4, name: "1.2.3" });
  assert.match(out, /VERSION_CODE=4/);
  assert.match(out, /VERSION_NAME=1\.2\.3/);
  assert.match(out, /# comment/);
});

test("bumpAndroid refuses a duplicate explicit code end-to-end (in-memory io)", () => {
  const files = new Map([["android/version.properties", "VERSION_CODE=5\nVERSION_NAME=1.0.0\n"]]);
  const io = { read: (p) => files.get(p), write: (p, s) => files.set(p, s) };
  assert.throws(() => bumpAndroid({ RELEASE_VERSION_CODE: "5" }, io), /duplicate or backwards/);
  const got = bumpAndroid({}, io);
  assert.deepEqual(got, { VERSION_CODE: 6, VERSION_NAME: "1.0.0" });
  assert.match(files.get("android/version.properties"), /VERSION_CODE=6/);
});

test("bumpAndroid refuses a version.properties without VERSION_NAME (no 1.0.0 default)", () => {
  const files = new Map([["android/version.properties", "VERSION_CODE=5\n"]]);
  const io = { read: (p) => files.get(p), write: (p, s) => files.set(p, s) };
  assert.throws(() => bumpAndroid({}, io), /has no VERSION_NAME/);
  // An explicit RELEASE_VERSION_NAME must not mask the incomplete file either:
  // the committed marketing version has to exist before it can be raised.
  assert.throws(() => bumpAndroid({ RELEASE_VERSION_NAME: "1.0.2" }, io), /has no VERSION_NAME/);
  assert.equal(files.get("android/version.properties"), "VERSION_CODE=5\n");
});

const pbxFixture = [
  "CURRENT_PROJECT_VERSION = 2;",
  "MARKETING_VERSION = 1.0.0;",
  "CURRENT_PROJECT_VERSION = 2;",
  "MARKETING_VERSION = 1.0.0;",
].join("\n");

test("ios bump rewrites every build setting and optionally the marketing version", () => {
  const out = bumpPbxproj(pbxFixture, { build: 3, name: "2.0.0" });
  assert.equal((out.match(/CURRENT_PROJECT_VERSION = 3;/g) || []).length, 2);
  assert.equal((out.match(/MARKETING_VERSION = 2\.0\.0;/g) || []).length, 2);
  const keep = bumpPbxproj(pbxFixture, { build: 3 });
  assert.match(keep, /MARKETING_VERSION = 1\.0\.0;/);
});

test("ios bump refuses divergent committed build numbers", () => {
  const divergent =
    "CURRENT_PROJECT_VERSION = 2;\nCURRENT_PROJECT_VERSION = 9;\nMARKETING_VERSION = 1.0.0;\n";
  assert.throws(() => bumpPbxproj(divergent, { build: 3 }), /exactly one distinct/);
});

test("bumpIos derives the candidate from the committed pbxproj value", () => {
  const files = new Map([["ios/App/App.xcodeproj/project.pbxproj", pbxFixture]]);
  const io = { read: (p) => files.get(p), write: (p, s) => files.set(p, s) };
  const got = bumpIos({ RELEASE_VERSION_OFFSET: "2" }, io);
  assert.deepEqual(got, { CURRENT_PROJECT_VERSION: 5, MARKETING_VERSION: "1.0.0" });
  assert.throws(() => bumpIos({ RELEASE_VERSION_CODE: "2" }, io), /duplicate or backwards/);
});

// The marketing version is declared four times: android/version.properties,
// iOS MARKETING_VERSION, package.json/package-lock and APP.version (About).
// W26-R2-P3-1: a bump must rewrite every mirror, not just the native file.
const MIRROR_FIXTURES = () => [
  ["package.json", '{\n  "name": "burgonomics",\n  "version": "1.0.0"\n}\n'],
  [
    "package-lock.json",
    '{\n  "name": "burgonomics",\n  "version": "1.0.0",\n  "lockfileVersion": 3,\n  "packages": {\n    "": {\n      "name": "burgonomics",\n      "version": "1.0.0"\n    },\n    "node_modules/a": {\n      "version": "9.9.9"\n    }\n  }\n}\n',
  ],
  [
    "src/core/constants/app.ts",
    'export const APP = {\n  name: "BURGONOMICS",\n  version: "1.0.0",\n} as const;\n',
  ],
  [".env.example", "VITE_APP_ENV=staging\nVITE_APP_VERSION=1.0.0\n"],
  [
    "vitest.setup.ts",
    'process.env.VITE_APP_ENV = "development";\nprocess.env.VITE_APP_VERSION = "1.0.0";\n',
  ],
  [
    "src/core/config/env.ts",
    'export const appConfig = {\n  appVersion: readEnv("VITE_APP_VERSION", "1.0.0"),\n};\n',
  ],
];

/** Every mirror must read `name`; dependency pins must not move. */
function assertMirrors(files, name) {
  assert.equal(JSON.parse(files.get("package.json")).version, name, "package.json");
  const lock = JSON.parse(files.get("package-lock.json"));
  assert.equal(lock.version, name, "lock root version");
  assert.equal(lock.packages[""].version, name, "lock root package entry");
  assert.equal(lock.packages["node_modules/a"].version, "9.9.9", "dependency pins must not move");
  assert.match(files.get("src/core/constants/app.ts"), new RegExp(`version: "${name}"`));
  assert.equal(files.get(".env.example"), `VITE_APP_ENV=staging\nVITE_APP_VERSION=${name}\n`);
  assert.match(
    files.get("vitest.setup.ts"),
    new RegExp(`process\\.env\\.VITE_APP_VERSION = "${name}";`),
  );
  assert.match(
    files.get("src/core/config/env.ts"),
    new RegExp(`readEnv\\("VITE_APP_VERSION", "${name}"\\)`),
  );
}

test("the Android lane keeps package, lock and APP.version aligned with the native name", () => {
  const files = new Map([
    ["android/version.properties", "VERSION_CODE=5\nVERSION_NAME=1.0.0\n"],
    ...MIRROR_FIXTURES(),
  ]);
  const io = { read: (p) => files.get(p), write: (p, s) => files.set(p, s) };
  const got = bumpAndroid({ RELEASE_VERSION_NAME: "1.0.1" }, io);
  assert.deepEqual(got, { VERSION_CODE: 6, VERSION_NAME: "1.0.1" });
  assert.match(files.get("android/version.properties"), /VERSION_NAME=1\.0\.1/);
  assertMirrors(files, "1.0.1");
});

test("the iOS lane keeps the same mirrors aligned when it writes a marketing version", () => {
  const files = new Map([
    ["ios/App/App.xcodeproj/project.pbxproj", pbxFixture],
    ...MIRROR_FIXTURES(),
  ]);
  const io = { read: (p) => files.get(p), write: (p, s) => files.set(p, s) };
  const got = bumpIos({ RELEASE_VERSION_NAME: "2.0.0" }, io);
  assert.deepEqual(got, { CURRENT_PROJECT_VERSION: 3, MARKETING_VERSION: "2.0.0" });
  assert.match(files.get("ios/App/App.xcodeproj/project.pbxproj"), /MARKETING_VERSION = 2\.0\.0;/);
  assertMirrors(files, "2.0.0");
});

test("mirror bumps refuse malformed input instead of guessing", () => {
  assert.throws(
    () => bumpAppConstants("export const APP = { name: 'BURGONOMICS' } as const;", "1.0.1"),
    /exactly one APP version literal/,
  );
  assert.throws(
    () => bumpAppConstants('version: "1.0.0";\nversion: "1.0.1";', "1.0.2"),
    /exactly one APP version literal/,
  );
  assert.throws(() => bumpPackageJson("not json", "1.0.1"));
  assert.throws(() => bumpPackageLock('{"version":"1.0.0"}', "1.0"), /X\.Y\.Z/);
  assert.throws(() => bumpPackageJson('{"version":"1.0.0"}', "1.0"), /X\.Y\.Z/);
  assert.throws(() => bumpEnvExample("VITE_APP_ENV=staging\n", "1.0.1"), /VITE_APP_VERSION/);
  assert.throws(() => bumpVitestSetup("", "1.0.1"), /VITE_APP_VERSION/);
  assert.throws(() => bumpEnvTs("", "1.0.1"), /VITE_APP_VERSION/);
  assert.throws(
    () => bumpEnvExample("VITE_APP_VERSION=1.0.0\nVITE_APP_VERSION=1.0.1\n", "1.0.2"),
    /exactly one VITE_APP_VERSION/,
  );
});
