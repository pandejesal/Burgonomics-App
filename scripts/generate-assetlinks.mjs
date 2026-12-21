/**
 * generate-assetlinks.mjs — Android Digital Asset Links generator/verifier.
 *
 * WHY THIS EXISTS
 * ---------------
 * `public/.well-known/assetlinks.json` authorises Android App Links: without a
 * fingerprint that matches the SHIPPED upload certificate, every https link on
 * burgonomics.web.app (the only host that serves this association file) opens
 * in the browser instead of the app. The file used to be
 * hand-maintained with no check, and NATIVE-RELEASE.md claimed it was
 * "generated at build time" — it was not. This script is that generator, and
 * its default mode VERIFIES the committed file instead of writing it.
 *
 * PINNED FINGERPRINTS
 * -------------------
 * The upload-certificate SHA-256 values below are the release keys the
 * committed `public/.well-known/assetlinks.json` already publishes, and the
 * same values the workspace-level store submission guide records
 * (`../STORE_SUBMISSION_GUIDE.md` — parent workspace only, not in this clone,
 * so this script never reads it). They are pins, not secrets: fingerprints are
 * public by design (they are served from `/.well-known/`). A rotation must
 * update this constant in the same review as the store upload, or every App
 * Link silently fails verification.
 *
 * FAIL-CLOSED CONTRACT
 * --------------------
 * - No fingerprint source (no pins, no env override) throws — it never writes
 *   an empty or placeholder assetlinks.json.
 * - A malformed fingerprint (not 32 colon-separated hex bytes) throws.
 * - Every package in PINNED_FINGERPRINTS must resolve to at least one
 *   fingerprint; a missing entry throws instead of authorising nothing.
 * - `--check` (default) exits 1 on a missing, unparseable or drifted file.
 *   Nothing is ever fabricated.
 * - When RELEASE_CERT_SHA256 is set (the signing lane's upload-certificate pin),
 *   the published `com.burgonomics` fingerprint must equal it. A mismatch or a
 *   malformed pin exits 1; `--require-release-cert` makes an ABSENT pin an error
 *   too, which is what the Android release workflow runs. Staging/dev lanes
 *   never sign with the release key, so an absent pin is allowed there — a
 *   present one is always checked.
 * - PLAY_APP_SIGNING_CERT_SHA256 is the certificate Google Play uses to sign the
 *   INSTALLED app when Play App Signing is enabled. Android verifies App Links
 *   against that certificate, not the upload key, so when this pin is set it
 *   decides the assetlinks match (precedence over RELEASE_CERT_SHA256) and must
 *   be published. RELEASE_CERT_SHA256 stays the artifact-signing pin
 *   (verify-release-cert.sh) and is still shape-checked. A malformed Play pin
 *   never falls back to the upload pin: that would prove the wrong certificate.
 *   The release lane (--require-release-cert) therefore requires EITHER the Play
 *   pin OR the explicit repo variable PLAY_APP_SIGNING_NOT_ENROLLED=true (owner
 *   confirmation that Play App Signing is not enabled); silence is not allowed
 *   to assume the wrong certificate.
 *
 * USAGE
 *   node scripts/generate-assetlinks.mjs            # verify the committed file
 *   node scripts/generate-assetlinks.mjs --check    # same, explicit
 *   node scripts/generate-assetlinks.mjs --write    # regenerate after a key rotation
 *   node scripts/generate-assetlinks.mjs --check --require-release-cert
 *                                                   # release lane: the committed
 *                                                   # customer pin MUST include
 *                                                   # the configured signing cert
 *
 * ENV (override for a deliberate rotation; same shape as the pins):
 *   ANDROID_ASSETLINKS_PINS='{"com.burgonomics":["AA:.."],"com.burgonomics.partner":["BB:.."]}'
 *   RELEASE_CERT_SHA256='15:3F:..'          # upload cert; compared, never logged
 *   PLAY_APP_SIGNING_CERT_SHA256='AB:..'    # Play app-signing cert; takes
 *                                          # precedence for the assetlinks check
 *   PLAY_APP_SIGNING_NOT_ENROLLED=true     # release lane confirmation that Play
 *                                          # App Signing is not enabled (used
 *                                          # only when no Play pin is set)
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const ASSETLINKS_PATH = "public/.well-known/assetlinks.json";

/** Release upload-certificate SHA-256 fingerprints, one list per package. */
export const PINNED_FINGERPRINTS = Object.freeze({
  "com.burgonomics": [
    "15:3F:30:0D:12:CB:D6:8C:A2:2C:D6:C7:1C:32:41:41:C6:47:A2:4B:47:0C:BD:6C:3E:54:C3:FD:A6:E5:CD:54",
  ],
  "com.burgonomics.partner": [
    "25:C9:63:BC:E4:6F:15:A4:0B:2D:D6:34:88:6F:83:25:BA:D4:34:32:8F:8C:CC:A7:83:68:73:62:8E:C3:CF:D7",
  ],
});

const PACKAGE_NAME = /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/;

/** The package this repository publishes; the release cert pin belongs to it. */
export const CUSTOMER_PACKAGE = "com.burgonomics";

/** The signing lane's upload-certificate pin (android-build.yml, verify-release-cert.sh). */
export const RELEASE_CERT_ENV_VAR = "RELEASE_CERT_SHA256";

/**
 * The Play app-signing certificate pin. When Play App Signing is enabled, the
 * installed app is re-signed by Google, so this -- not the upload certificate --
 * is what Android verifies App Links against. Optional: an app that is not
 * enrolled is installed with the upload certificate itself.
 */
export const PLAY_APP_SIGNING_CERT_ENV_VAR = "PLAY_APP_SIGNING_CERT_SHA256";

/**
 * Explicit owner/operator confirmation for the release lane that the app is
 * NOT enrolled in Play App Signing (the upload certificate is the installed
 * app certificate). Exact string 'true' only; required when no Play pin is set.
 */
export const PLAY_APP_SIGNING_NOT_ENROLLED_ENV_VAR = "PLAY_APP_SIGNING_NOT_ENROLLED";

/** Normalise one fingerprint to the upper-case, colon-separated form. */
export function normalizeFingerprint(value) {
  const compact = String(value ?? "").replace(/[^0-9a-fA-F]/g, "");
  if (compact.length !== 64) {
    throw new Error(
      `assetlinks fingerprint must be 32 hex bytes (64 hex chars), got ${JSON.stringify(value)}. ` +
        `Read it from the upload keystore: keytool -list -v -keystore <file> (SHA256).`,
    );
  }
  return compact.toUpperCase().match(/.{2}/g).join(":");
}

/**
 * Resolve the fingerprint map. The committed pins are the default; a deliberate
 * rotation may override them through ANDROID_ASSETLINKS_PINS. Any source that
 * yields no usable package/fingerprint fails closed.
 */
export function resolvePins(env = process.env) {
  const raw = env.ANDROID_ASSETLINKS_PINS?.trim();
  let source;
  if (raw) {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error(`ANDROID_ASSETLINKS_PINS is not valid JSON: ${error.message}`);
    }
    source = parsed;
  } else {
    source = PINNED_FINGERPRINTS;
  }

  if (!source || typeof source !== "object" || Array.isArray(source)) {
    throw new Error(
      "no Android App Links fingerprints configured: set ANDROID_ASSETLINKS_PINS to a " +
        "package -> fingerprint[] JSON object. Refusing to write an empty assetlinks.json.",
    );
  }

  const pins = {};
  for (const [packageName, fingerprints] of Object.entries(source)) {
    if (!PACKAGE_NAME.test(packageName)) {
      throw new Error(`assetlinks package name is invalid: ${JSON.stringify(packageName)}`);
    }
    const list = Array.isArray(fingerprints) ? fingerprints : [];
    if (list.length === 0) {
      throw new Error(
        `assetlinks package ${packageName} has no fingerprint — refusing to publish an ` +
          `entry that authorises nothing.`,
      );
    }
    pins[packageName] = list.map(normalizeFingerprint);
  }
  if (Object.keys(pins).length === 0) {
    throw new Error("no assetlinks packages resolved; refusing to write an empty file");
  }
  return pins;
}

/** Build the Digital Asset Links document for the pinned packages. */
export function buildAssetLinks(pins) {
  return Object.entries(pins).map(([packageName, fingerprints]) => ({
    relation: ["delegate_permission/common.handle_all_urls"],
    target: {
      namespace: "android_app",
      package_name: packageName,
      sha256_cert_fingerprints: fingerprints,
    },
  }));
}

export function serializeAssetLinks(pins) {
  return `${JSON.stringify(buildAssetLinks(pins), null, 2)}\n`;
}

function readCommitted(target) {
  if (!existsSync(target)) {
    throw new Error(`${target} is missing — Android App Links would verify against nothing`);
  }
  try {
    return JSON.parse(readFileSync(target, "utf8"));
  } catch (error) {
    throw new Error(`${target} is not valid JSON: ${error.message}`);
  }
}

/**
 * Compare the committed document with the pinned one. Returns a list of
 * human-readable drift descriptions; empty means equal.
 */
export function diffAssetLinks(committed, pins) {
  const expected = buildAssetLinks(pins);
  const problems = [];
  if (!Array.isArray(committed)) {
    return ["committed assetlinks.json must be a JSON array"];
  }
  if (committed.length !== expected.length) {
    problems.push(
      `committed assetlinks.json has ${committed.length} entries, pinned source has ${expected.length}`,
    );
  }
  const byPackage = new Map(
    committed
      .filter((entry) => entry && typeof entry === "object")
      .map((entry) => [entry?.target?.package_name, entry]),
  );
  for (const expectedEntry of expected) {
    const packageName = expectedEntry.target.package_name;
    const actual = byPackage.get(packageName);
    if (!actual) {
      problems.push(`${packageName} is missing from the committed assetlinks.json`);
      continue;
    }
    if (actual?.target?.namespace !== "android_app") {
      problems.push(`${packageName} target.namespace is not android_app`);
    }
    const actualFingerprints = (actual?.target?.sha256_cert_fingerprints ?? []).map((value) =>
      String(value).toUpperCase(),
    );
    if (actualFingerprints.join(",") !== expectedEntry.target.sha256_cert_fingerprints.join(",")) {
      problems.push(
        `${packageName} fingerprints differ from the pinned release certificate ` +
          `(committed: ${actualFingerprints.join(", ") || "none"})`,
      );
    }
    if (
      JSON.stringify(actual?.relation) !== JSON.stringify(expectedEntry.relation) ||
      Object.keys(actual).length !== Object.keys(expectedEntry).length
    ) {
      problems.push(
        `${packageName} relation/shape differs from delegate_permission/common.handle_all_urls`,
      );
    }
  }
  for (const packageName of byPackage.keys()) {
    if (!expected.some((entry) => entry.target.package_name === packageName)) {
      problems.push(`committed assetlinks.json declares an unpinned package: ${packageName}`);
    }
  }
  return problems;
}

/**
 * Normalise one configured pin, recording a problem instead of throwing.
 * An absent value returns undefined without a problem (presence is judged by
 * the caller); a malformed one is always a problem, never a guess.
 * @param {string | undefined} rawValue
 * @param {string} name
 * @param {string[]} problems
 * @returns {string | undefined}
 */
function parsePin(rawValue, name, problems) {
  const raw = String(rawValue ?? "").trim();
  if (raw === "") return undefined;
  try {
    return normalizeFingerprint(raw);
  } catch (error) {
    problems.push(`${name} is not a usable fingerprint: ${error.message}`);
    return undefined;
  }
}

/**
 * Cross-check the published customer fingerprint against the certificate pins
 * the signing lane configures. Returns a list of human-readable problems;
 * empty means consistent.
 *
 * The rules are explicit so no lane is ambiguous:
 * - absent pins and `required: false` (local dev, PR CI, staging) -> no
 *   problem: those lanes never sign with the release key, so there is nothing
 *   to match;
 * - absent RELEASE_CERT_SHA256 and `required: true` (the Android release lane)
 *   -> problem: a release that cannot name its upload certificate cannot be
 *   verified;
 * - malformed pin -> problem, never normalised into a guess;
 * - the expected certificate is RELEASE_CERT_SHA256 unless
 *   PLAY_APP_SIGNING_CERT_SHA256 is configured. With Play App Signing the
 *   installed app carries Google's app-signing certificate, so the Play pin
 *   takes precedence; a malformed Play pin does NOT fall back to the upload pin
 *   (that would prove the wrong certificate);
 * - expected pin present but not among the published `com.burgonomics`
 *   fingerprints -> problem: App Links would verify against a certificate the
 *   installed app is not signed with.
 * @param {Record<string, string[]>} pins resolved package -> fingerprint map
 * @param {string | undefined} rawValue RELEASE_CERT_SHA256 as configured
 * @param {{ required?: boolean, playAppSigningCert?: string | undefined, playAppSigningNotEnrolled?: boolean | string | undefined }} [options]
 * @returns {string[]}
 */
export function crossCheckReleaseCert(pins, rawValue, options = {}) {
  const required = options.required === true;
  const problems = [];

  const release = parsePin(rawValue, RELEASE_CERT_ENV_VAR, problems);
  if (release === undefined && String(rawValue ?? "").trim() === "" && required) {
    problems.push(
      `${RELEASE_CERT_ENV_VAR} is not set - the release lane must configure the upload ` +
        `certificate it signs with, or the published assetlinks.json cannot be verified`,
    );
  }

  const playRaw = String(options.playAppSigningCert ?? "").trim();
  const play = parsePin(playRaw, PLAY_APP_SIGNING_CERT_ENV_VAR, problems);
  if (playRaw !== "" && play === undefined) return problems;

  // Fail closed on an unconfirmed enrollment state: the release lane must know
  // whether Play re-signs the installed app, rather than guessing the upload
  // certificate is the installed-app certificate.
  const notEnrolled =
    options.playAppSigningNotEnrolled === true || options.playAppSigningNotEnrolled === "true";
  if (required && playRaw === "" && !notEnrolled) {
    problems.push(
      `${PLAY_APP_SIGNING_CERT_ENV_VAR} is not set and ${PLAY_APP_SIGNING_NOT_ENROLLED_ENV_VAR} ` +
        `is not 'true' - confirm in Play Console whether the app is enrolled in Play App Signing ` +
        `and set the Play app-signing certificate pin, or set ${PLAY_APP_SIGNING_NOT_ENROLLED_ENV_VAR}=true ` +
        `when it is not enrolled`,
    );
  }

  const expected = play ?? release;
  const expectedName = play !== undefined ? PLAY_APP_SIGNING_CERT_ENV_VAR : RELEASE_CERT_ENV_VAR;
  if (expected === undefined) return problems;

  const published = pins?.[CUSTOMER_PACKAGE] ?? [];
  if (published.length === 0) {
    problems.push(
      `assetlinks.json has no ${CUSTOMER_PACKAGE} fingerprint to compare with ` +
        `${expectedName} — every App Link would verify against nothing`,
    );
    return problems;
  }
  if (!published.includes(expected)) {
    problems.push(
      `${CUSTOMER_PACKAGE} assetlinks fingerprints (${published.join(", ")}) do not include ` +
        `${expectedName} (${expected}) — App Links would verify against a certificate ` +
        `the installed app is not signed with. Rotate the pin deliberately: update ` +
        `PINNED_FINGERPRINTS and the signing secret in the same review, then run ` +
        `\`ANDROID_ASSETLINKS_PINS=... node scripts/generate-assetlinks.mjs --write\`.`,
    );
  }
  return problems;
}

function main(argv, env = process.env) {
  const flags = new Set(argv);
  const unknown = argv.filter(
    (arg) => arg !== "--write" && arg !== "--check" && arg !== "--require-release-cert",
  );
  if (unknown.length > 0) {
    throw new Error(
      `unknown argument(s) ${unknown.join(", ")}; expected --check, --write or ` +
        `--require-release-cert`,
    );
  }
  const write = flags.has("--write");
  const requireReleaseCert = flags.has("--require-release-cert");
  const pins = resolvePins(env);
  const target = path.resolve(ASSETLINKS_PATH);
  const playAppSigningCert = env[PLAY_APP_SIGNING_CERT_ENV_VAR];
  const playAppSigningNotEnrolled = env[PLAY_APP_SIGNING_NOT_ENROLLED_ENV_VAR] === "true";
  if (write) {
    // A regeneration must not publish a fingerprint that contradicts the pin the
    // signing lane is configured with. An absent pin is still allowed: the write
    // is a deliberate rotation step and CI never runs it.
    const certProblems = crossCheckReleaseCert(pins, env[RELEASE_CERT_ENV_VAR], {
      required: requireReleaseCert,
      playAppSigningCert,
      playAppSigningNotEnrolled,
    });
    if (certProblems.length > 0) {
      for (const problem of certProblems) console.error(`::error::${problem}`);
      process.exitCode = 1;
      return;
    }
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, serializeAssetLinks(pins));
    console.log(`assetlinks.json written from ${Object.keys(pins).length} pinned package(s)`);
    return;
  }

  const problems = [
    ...diffAssetLinks(readCommitted(target), pins),
    ...crossCheckReleaseCert(pins, env[RELEASE_CERT_ENV_VAR], {
      required: requireReleaseCert,
      playAppSigningCert,
      playAppSigningNotEnrolled,
    }),
  ];
  if (problems.length > 0) {
    for (const problem of problems) console.error(`::error::${problem}`);
    console.error(
      "assetlinks.json does not match the pinned release fingerprints. Rotate deliberately " +
        "(ANDROID_ASSETLINKS_PINS=... node scripts/generate-assetlinks.mjs --write) and commit it.",
    );
    process.exitCode = 1;
    return;
  }
  const certNote =
    String(playAppSigningCert ?? "").trim() !== ""
      ? ` (matches ${PLAY_APP_SIGNING_CERT_ENV_VAR})`
      : String(env[RELEASE_CERT_ENV_VAR] ?? "").trim() === ""
        ? " (no certificate pin configured: staging/dev lane)"
        : ` (matches ${RELEASE_CERT_ENV_VAR})`;
  console.log(
    `assetlinks.json matches the pinned fingerprints (${Object.keys(pins).length} packages)${certNote}`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  }
}
