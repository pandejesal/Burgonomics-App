// generate-assetlinks.test.mjs — contract guard for the Android App Links file.
//
// The committed public/.well-known/assetlinks.json is what Android checks
// before it opens a burgonomics.web.app link in the app. It used to be
// hand-edited with no verification, so a stale fingerprint (or a package that
// authorises nothing) could ship silently. The generator fails closed on missing
// or malformed fingerprints and its default mode VERIFIES the committed file.
//
// Run: node --test scripts/generate-assetlinks.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  ASSETLINKS_PATH,
  CUSTOMER_PACKAGE,
  PINNED_FINGERPRINTS,
  RELEASE_CERT_ENV_VAR,
  buildAssetLinks,
  crossCheckReleaseCert,
  diffAssetLinks,
  normalizeFingerprint,
  resolvePins,
  serializeAssetLinks,
} from "./generate-assetlinks.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CUSTOMER_ROOT = path.resolve(HERE, "..");
const SCRIPT = path.join(HERE, "generate-assetlinks.mjs");
const COMMITTED = path.join(CUSTOMER_ROOT, ASSETLINKS_PATH);

const run = (cwd, args, env = {}) =>
  spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd,
    encoding: "utf8",
    timeout: 120000,
    // Hermetic: a developer's exported RELEASE_CERT_SHA256 must not change what
    // these tests assert. Individual tests opt in by passing it explicitly.
    env: { ...process.env, [RELEASE_CERT_ENV_VAR]: "", ...env },
  });

test("the committed assetlinks.json matches the pinned release fingerprints", () => {
  const committed = JSON.parse(fs.readFileSync(COMMITTED, "utf8"));
  assert.deepEqual(diffAssetLinks(committed, PINNED_FINGERPRINTS), []);
  const packages = committed.map((entry) => entry.target.package_name);
  assert.deepEqual(packages, ["com.burgonomics", "com.burgonomics.partner"]);
  for (const entry of committed) {
    assert.deepEqual(entry.relation, ["delegate_permission/common.handle_all_urls"]);
    assert.equal(entry.target.namespace, "android_app");
    assert.equal(entry.target.sha256_cert_fingerprints.length, 1);
  }
});

test("the generated document is the Digital Asset Links shape Android expects", () => {
  const document = buildAssetLinks(PINNED_FINGERPRINTS);
  assert.equal(document.length, 2);
  for (const entry of document) {
    assert.deepEqual(Object.keys(entry), ["relation", "target"]);
    assert.deepEqual(Object.keys(entry.target), [
      "namespace",
      "package_name",
      "sha256_cert_fingerprints",
    ]);
  }
  assert.match(serializeAssetLinks(PINNED_FINGERPRINTS), /\n$/);
});

test("a malformed fingerprint fails closed instead of being normalised into nonsense", () => {
  for (const value of ["", "not-a-fingerprint", "AA:BB", "0".repeat(63), "G".repeat(64)]) {
    assert.throws(() => normalizeFingerprint(value), /64 hex chars|32 hex bytes/, String(value));
  }
  assert.equal(
    normalizeFingerprint(
      "15:3f:30:0d:12:cb:d6:8c:a2:2c:d6:c7:1c:32:41:41:c6:47:a2:4b:47:0c:bd:6c:3e:54:c3:fd:a6:e5:cd:54",
    ),
    PINNED_FINGERPRINTS["com.burgonomics"][0],
    "case and separators are normalised to the published form",
  );
});

// ---------------------------------------------------------------------------
// W10-R2-F3: nothing compared the published customer fingerprint with the
// upload-certificate pin the signing lane configures (RELEASE_CERT_SHA256).
// A rotation that updated only one side shipped a release whose App Links
// silently never verified. The matrix below pins every lane's rule: match,
// mismatch, absent (optional locally, fatal on the release lane) and malformed.
// ---------------------------------------------------------------------------

test("the release certificate pin must match the published customer fingerprint", () => {
  const published = PINNED_FINGERPRINTS[CUSTOMER_PACKAGE][0];
  assert.deepEqual(crossCheckReleaseCert(PINNED_FINGERPRINTS, published), [], "match");
  // The pin arrives from a CI secret, so separators and case are not guaranteed.
  assert.deepEqual(
    crossCheckReleaseCert(PINNED_FINGERPRINTS, published.replace(/:/g, "").toLowerCase()),
    [],
    "a compact/lower-case pin is the same certificate",
  );

  const other = "AA:".repeat(31) + "AA";
  const mismatch = crossCheckReleaseCert(PINNED_FINGERPRINTS, other).join("\n");
  assert.match(mismatch, /do not include RELEASE_CERT_SHA256/, "mismatch must fail closed");
  assert.ok(
    mismatch.includes(published),
    "the problem names the published fingerprints (diagnosis, not a silent boolean)",
  );

  // Absent pin: allowed on dev/staging/PR lanes, fatal on the release lane.
  assert.deepEqual(crossCheckReleaseCert(PINNED_FINGERPRINTS, undefined), []);
  assert.deepEqual(crossCheckReleaseCert(PINNED_FINGERPRINTS, "   "), []);
  assert.match(
    crossCheckReleaseCert(PINNED_FINGERPRINTS, "", { required: true }).join("\n"),
    /RELEASE_CERT_SHA256 is not set/,
  );

  // Malformed pin is never normalised into a guess.
  for (const value of ["not-a-fingerprint", "AA:BB", "0".repeat(63), "G".repeat(64)]) {
    assert.match(
      crossCheckReleaseCert(PINNED_FINGERPRINTS, value).join("\n"),
      /not a usable fingerprint/,
      String(value),
    );
  }

  // No customer entry to compare against is itself a failure.
  assert.match(crossCheckReleaseCert({}, published).join("\n"), /no com\.burgonomics fingerprint/);
});

test("CLI --require-release-cert fails closed on absent, malformed and mismatched pins", () => {
  const published = PINNED_FINGERPRINTS[CUSTOMER_PACKAGE][0];
  const matched = run(CUSTOMER_ROOT, ["--check", "--require-release-cert"], {
    [RELEASE_CERT_ENV_VAR]: published,
  });
  assert.equal(matched.status, 0, `matching pin failed:\n${matched.stdout}\n${matched.stderr}`);
  assert.match(matched.stdout, /matches RELEASE_CERT_SHA256/);

  // Staging/dev: --check without --require-release-cert still passes with no pin.
  const laneWithoutPin = run(CUSTOMER_ROOT, ["--check"]);
  assert.equal(laneWithoutPin.status, 0, laneWithoutPin.stderr);

  const missing = run(CUSTOMER_ROOT, ["--check", "--require-release-cert"]);
  assert.notEqual(missing.status, 0, "the release lane must not pass without its cert pin");
  assert.match(missing.stderr, /RELEASE_CERT_SHA256 is not set/);

  const malformed = run(CUSTOMER_ROOT, ["--check"], { [RELEASE_CERT_ENV_VAR]: "AA:BB" });
  assert.notEqual(malformed.status, 0, "a malformed pin must fail even off the release lane");
  assert.match(malformed.stderr, /not a usable fingerprint/);

  const mismatched = run(CUSTOMER_ROOT, ["--check"], {
    [RELEASE_CERT_ENV_VAR]: "AA:".repeat(31) + "AA",
  });
  assert.notEqual(mismatched.status, 0, "a pin that disagrees with assetlinks must fail");
  assert.match(mismatched.stderr, /do not include RELEASE_CERT_SHA256/);
});

test("no fingerprint source fails closed: no empty or placeholder file is produced", () => {
  const empty = {};
  assert.throws(() => resolvePins({ ANDROID_ASSETLINKS_PINS: JSON.stringify(empty) }), /refusing/);
  assert.throws(
    () => resolvePins({ ANDROID_ASSETLINKS_PINS: JSON.stringify({ "com.burgonomics": [] }) }),
    /no fingerprint/,
  );
  assert.throws(() => resolvePins({ ANDROID_ASSETLINKS_PINS: "{" }), /not valid JSON/);
  assert.throws(
    () => resolvePins({ ANDROID_ASSETLINKS_PINS: JSON.stringify({ "not a package": ["AA"] }) }),
    /package name is invalid/,
  );
});

test("drift detection reports a changed, missing or unpinned package", () => {
  const committed = JSON.parse(fs.readFileSync(COMMITTED, "utf8"));
  const drifted = JSON.parse(JSON.stringify(committed));
  drifted[0].target.sha256_cert_fingerprints = ["AA:".repeat(31) + "AA"];
  assert.match(diffAssetLinks(drifted, PINNED_FINGERPRINTS).join("\n"), /fingerprints differ/);

  const short = [committed[0]];
  assert.match(diffAssetLinks(short, PINNED_FINGERPRINTS).join("\n"), /has 1 entries/);

  const extra = [
    ...committed,
    {
      relation: [],
      target: {
        namespace: "android_app",
        package_name: "com.example.other",
        sha256_cert_fingerprints: [],
      },
    },
  ];
  assert.match(diffAssetLinks(extra, PINNED_FINGERPRINTS).join("\n"), /unpinned package/);
});

test("CLI --check passes on the committed file and --write/--check round-trips in a temp dir", () => {
  const inRepo = run(CUSTOMER_ROOT, ["--check"]);
  assert.equal(inRepo.status, 0, `--check failed:\n${inRepo.stdout}\n${inRepo.stderr}`);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "assetlinks-"));
  try {
    const target = path.join(root, ASSETLINKS_PATH);
    const missing = run(root, ["--check"]);
    assert.notEqual(missing.status, 0, "a missing file must fail closed");
    assert.match(missing.stderr, /is missing/);

    const written = run(root, ["--write"]);
    assert.equal(written.status, 0, `--write failed:\n${written.stderr}`);
    const checked = run(root, ["--check"]);
    assert.equal(checked.status, 0, `--check after --write failed:\n${checked.stderr}`);

    const document = JSON.parse(fs.readFileSync(target, "utf8"));
    document[0].target.sha256_cert_fingerprints = ["00:".repeat(31) + "00"];
    fs.writeFileSync(target, JSON.stringify(document, null, 2) + "\n");
    const drift = run(root, ["--check"]);
    assert.notEqual(drift.status, 0, "drifted fingerprints must fail the check");
    assert.match(drift.stderr, /fingerprints differ/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
