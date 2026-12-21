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
  PLAY_APP_SIGNING_CERT_ENV_VAR,
  PLAY_APP_SIGNING_NOT_ENROLLED_ENV_VAR,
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
    // Hermetic: a developer's exported certificate pins must not change what
    // these tests assert. Individual tests opt in by passing them explicitly.
    env: {
      ...process.env,
      [RELEASE_CERT_ENV_VAR]: "",
      [PLAY_APP_SIGNING_CERT_ENV_VAR]: "",
      [PLAY_APP_SIGNING_NOT_ENROLLED_ENV_VAR]: "",
      ANDROID_ASSETLINKS_PINS: "",
      ...env,
    },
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

// ---------------------------------------------------------------------------
// W11-R2-F2: Android verifies App Links against the certificate the INSTALLED
// app is signed with. With Play App Signing that is Google's app-signing
// certificate, not the upload key RELEASE_CERT_SHA256 names -- so the upload
// pin alone both false-passes and false-fails depending on enrollment.
// PLAY_APP_SIGNING_CERT_SHA256 is optional and, when set, decides the
// assetlinks match; the upload pin stays the artifact-signing pin. A malformed
// Play pin never falls back to the upload pin: that would prove the wrong
// certificate.
// ---------------------------------------------------------------------------

test("the Play app-signing pin takes precedence over the upload pin for assetlinks", () => {
  const upload = PINNED_FINGERPRINTS[CUSTOMER_PACKAGE][0];
  const play = "AB:".repeat(31) + "AB";
  // Enrolled: assetlinks publishes the Play app-signing certificate.
  const enrolled = { [CUSTOMER_PACKAGE]: [play] };

  assert.deepEqual(
    crossCheckReleaseCert(enrolled, upload, { playAppSigningCert: play }),
    [],
    "precedence: a matching Play pin passes even though the upload pin is not published",
  );
  assert.match(
    crossCheckReleaseCert(PINNED_FINGERPRINTS, upload, { playAppSigningCert: play }).join("\n"),
    /do not include PLAY_APP_SIGNING_CERT_SHA256/,
    "precedence: a Play pin that disagrees with assetlinks fails even when the upload pin matches",
  );

  // Not enrolled: no Play pin configured, the upload pin is the app certificate.
  assert.deepEqual(crossCheckReleaseCert(PINNED_FINGERPRINTS, upload), []);

  // Missing Play pin is optional off the release lane...
  assert.deepEqual(crossCheckReleaseCert(enrolled, undefined, { playAppSigningCert: "" }), []);
  // ...but it never excuses the release lane's own upload pin: artifact
  // verification (verify-release-cert.sh) still needs a certificate to check.
  assert.match(
    crossCheckReleaseCert(enrolled, "", { required: true, playAppSigningCert: play }).join("\n"),
    /RELEASE_CERT_SHA256 is not set/,
  );

  // Malformed Play pin fails closed and does NOT fall back to the upload pin,
  // even when the upload pin is valid and published.
  for (const value of ["not-a-fingerprint", "AA:BB", "0".repeat(63), "G".repeat(64)]) {
    const problems = crossCheckReleaseCert(PINNED_FINGERPRINTS, upload, {
      playAppSigningCert: value,
    }).join("\n");
    assert.match(
      problems,
      /PLAY_APP_SIGNING_CERT_SHA256 is not a usable fingerprint/,
      String(value),
    );
    assert.doesNotMatch(problems, /RELEASE_CERT_SHA256/, "no fallback to the upload pin");
  }

  // A malformed upload pin stays a problem even when the Play pin decides the match.
  assert.match(
    crossCheckReleaseCert(enrolled, "AA:BB", { playAppSigningCert: play }).join("\n"),
    /RELEASE_CERT_SHA256 is not a usable fingerprint/,
  );
});

test("CLI --require-release-cert fails closed on absent, malformed, mismatched or unconfirmed pins", () => {
  const published = PINNED_FINGERPRINTS[CUSTOMER_PACKAGE][0];
  // Without a Play pin the release lane must carry explicit not-enrolled
  // confirmation; silence is refused instead of assumed.
  const unconfirmed = run(CUSTOMER_ROOT, ["--check", "--require-release-cert"], {
    [RELEASE_CERT_ENV_VAR]: published,
  });
  assert.notEqual(unconfirmed.status, 0, "the release lane must not assume Play App Signing state");
  assert.match(unconfirmed.stderr, /PLAY_APP_SIGNING_CERT_SHA256 is not set/);
  assert.match(unconfirmed.stderr, /PLAY_APP_SIGNING_NOT_ENROLLED/);

  const wrongCase = run(CUSTOMER_ROOT, ["--check", "--require-release-cert"], {
    [RELEASE_CERT_ENV_VAR]: published,
    [PLAY_APP_SIGNING_NOT_ENROLLED_ENV_VAR]: "TRUE",
  });
  assert.notEqual(wrongCase.status, 0, "only exact lowercase true confirms not-enrolled");

  const matched = run(CUSTOMER_ROOT, ["--check", "--require-release-cert"], {
    [RELEASE_CERT_ENV_VAR]: published,
    [PLAY_APP_SIGNING_NOT_ENROLLED_ENV_VAR]: "true",
  });
  assert.equal(matched.status, 0, `matching pin failed:\n${matched.stdout}\n${matched.stderr}`);
  assert.match(matched.stdout, /matches RELEASE_CERT_SHA256/);

  // A configured Play pin decides the check without needing the not-enrolled flag.
  const matchedPlay = run(CUSTOMER_ROOT, ["--check", "--require-release-cert"], {
    [RELEASE_CERT_ENV_VAR]: published,
    [PLAY_APP_SIGNING_CERT_ENV_VAR]: published,
  });
  assert.equal(
    matchedPlay.status,
    0,
    `matching Play pin failed:\n${matchedPlay.stdout}\n${matchedPlay.stderr}`,
  );
  assert.match(matchedPlay.stdout, /matches PLAY_APP_SIGNING_CERT_SHA256/);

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

  // The Play app-signing pin is read from the same contract and reported
  // honestly: the committed fingerprint it names passes, a malformed one fails.
  const playPin = run(CUSTOMER_ROOT, ["--check"], {
    [PLAY_APP_SIGNING_CERT_ENV_VAR]: PINNED_FINGERPRINTS[CUSTOMER_PACKAGE][0],
  });
  assert.equal(playPin.status, 0, `matching Play pin failed:\n${playPin.stderr}`);
  assert.match(playPin.stdout, /matches PLAY_APP_SIGNING_CERT_SHA256/);

  const malformedPlay = run(CUSTOMER_ROOT, ["--check"], {
    [PLAY_APP_SIGNING_CERT_ENV_VAR]: "AA:BB",
  });
  assert.notEqual(malformedPlay.status, 0, "a malformed Play pin must fail closed");
  assert.match(malformedPlay.stderr, /PLAY_APP_SIGNING_CERT_SHA256 is not a usable fingerprint/);
});

test("malformed certificate pins never echo the raw secret value into output", () => {
  const sentinel = "SENTINEL-CERT-PIN-RAW-VALUE";
  const upload = run(CUSTOMER_ROOT, ["--check", "--require-release-cert"], {
    [RELEASE_CERT_ENV_VAR]: sentinel,
    [PLAY_APP_SIGNING_NOT_ENROLLED_ENV_VAR]: "true",
  });
  assert.notEqual(upload.status, 0);
  assert.ok(!upload.stderr.includes(sentinel), upload.stderr);
  assert.ok(!upload.stdout.includes(sentinel), upload.stdout);

  const play = run(CUSTOMER_ROOT, ["--check", "--require-release-cert"], {
    [PLAY_APP_SIGNING_CERT_ENV_VAR]: sentinel,
  });
  assert.notEqual(play.status, 0);
  assert.ok(!play.stderr.includes(sentinel), play.stderr);
  assert.ok(!play.stdout.includes(sentinel), play.stdout);

  const direct = crossCheckReleaseCert(PINNED_FINGERPRINTS, sentinel, {
    playAppSigningCert: sentinel,
  }).join("\n");
  assert.ok(!direct.includes(sentinel), direct);
});

test("hermetic child env ignores an exported ANDROID_ASSETLINKS_PINS override", () => {
  const previous = process.env.ANDROID_ASSETLINKS_PINS;
  process.env.ANDROID_ASSETLINKS_PINS = "this is not valid JSON";
  try {
    const result = run(CUSTOMER_ROOT, ["--check"]);
    assert.equal(result.status, 0, `--check failed:\n${result.stdout}\n${result.stderr}`);
  } finally {
    if (previous === undefined) delete process.env.ANDROID_ASSETLINKS_PINS;
    else process.env.ANDROID_ASSETLINKS_PINS = previous;
  }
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
