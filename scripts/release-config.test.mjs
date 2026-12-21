/**
 * Behavioural tests for the production release-config guard
 * (`scripts/release-config.ts`), run with plain `node --test` so they need no
 * vitest, no build and no credentials.
 *
 * The guard is TypeScript, but it uses only erasable syntax (a type-only
 * `import type { Plugin }`), so Node's type stripping loads it directly.
 *
 * Covers the C2 finding: production mode had no backend-identity allowlist, so
 * `VITE_FIREBASE_PROJECT_ID=burgonomics-7faa8` (the STAGING project that
 * `.env.example` ships) passed a production build as long as the Razorpay key,
 * VITE_APP_ENV and API bases looked right.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  NON_PRODUCTION_PROJECT_IDS,
  PRODUCTION_PROJECT_ID,
  assertReleaseConfig,
} from "./release-config.ts";
import { prepareConfig } from "./prepare-native-config.mjs";
import { isProductionApiUrl } from "./production-url.mjs";

/** A fully valid production environment. */
const validProduction = {
  VITE_APP_ENV: "production",
  VITE_FIREBASE_PROJECT_ID: "burgonomics-prod",
  VITE_RAZORPAY_KEY_ID: "rzp_live_abcdef123456",
  VITE_API_BASE_URL: "https://api.burgonomics.com",
  VITE_PAYMENTS_API_BASE_URL: "https://api.burgonomics.com/payments",
};

const STAGING_PROJECT_ID = "burgonomics-7faa8";

test("the allowlist names the production project and the staging one it refuses", () => {
  assert.equal(PRODUCTION_PROJECT_ID, "burgonomics-prod");
  assert.deepEqual([...NON_PRODUCTION_PROJECT_IDS], [STAGING_PROJECT_ID]);
  assert.notEqual(PRODUCTION_PROJECT_ID, STAGING_PROJECT_ID);
});

test("production accepts the allowlisted project id", () => {
  assert.doesNotThrow(() =>
    assertReleaseConfig("production", {
      ...validProduction,
      VITE_FIREBASE_PROJECT_ID: PRODUCTION_PROJECT_ID,
    }),
  );
});

test("production rejects the staging project id even when every other value is valid", () => {
  assert.throws(
    () =>
      assertReleaseConfig("production", {
        ...validProduction,
        VITE_FIREBASE_PROJECT_ID: STAGING_PROJECT_ID,
      }),
    /VITE_FIREBASE_PROJECT_ID[\s\S]*staging/i,
  );
});

test("production rejects any other (non-allowlisted) project id", () => {
  for (const projectId of ["burgonomics-dev", "burgonomics-staging", "some-other-project"]) {
    assert.throws(
      () =>
        assertReleaseConfig("production", {
          ...validProduction,
          VITE_FIREBASE_PROJECT_ID: projectId,
        }),
      /VITE_FIREBASE_PROJECT_ID/,
      `${projectId} must not pass a production build`,
    );
  }
});

test("an unset or blank project id is a production build error", () => {
  // firebase.ts throws at module load without VITE_FIREBASE_PROJECT_ID, so a
  // production bundle built without it can only boot into the config-error
  // screen. The build guard must name the variable instead of shipping it.
  for (const projectId of [undefined, "", "   "]) {
    assert.throws(
      () =>
        assertReleaseConfig("production", {
          ...validProduction,
          VITE_FIREBASE_PROJECT_ID: projectId,
        }),
      /VITE_FIREBASE_PROJECT_ID[\s\S]*unset/i,
      `${JSON.stringify(projectId)} must not pass a production build`,
    );
  }
});

test("the live-key, VITE_APP_ENV and HTTPS guards are unchanged", () => {
  const productionEnv = {
    ...validProduction,
    VITE_FIREBASE_PROJECT_ID: PRODUCTION_PROJECT_ID,
  };
  assert.throws(
    () => assertReleaseConfig("production", { ...productionEnv, VITE_RAZORPAY_KEY_ID: "" }),
    /VITE_RAZORPAY_KEY_ID/,
  );
  assert.throws(
    () =>
      assertReleaseConfig("production", {
        ...productionEnv,
        VITE_RAZORPAY_KEY_ID: "rzp_test_abcdef123456",
      }),
    /VITE_RAZORPAY_KEY_ID/,
  );
  assert.throws(
    () => assertReleaseConfig("production", { ...productionEnv, VITE_APP_ENV: "staging" }),
    /VITE_APP_ENV=production/,
  );
  assert.throws(
    () =>
      assertReleaseConfig("production", {
        ...productionEnv,
        VITE_API_BASE_URL: "http://api.burgonomics.com",
      }),
    /HTTPS/,
  );
  assert.throws(
    () =>
      assertReleaseConfig("production", {
        ...productionEnv,
        VITE_PAYMENTS_API_BASE_URL: "https://localhost:5001/payments",
      }),
    /HTTPS/,
  );
});

test("staging is untouched: it still accepts the staging project and test keys", () => {
  assert.doesNotThrow(() =>
    assertReleaseConfig("staging", {
      VITE_FIREBASE_PROJECT_ID: STAGING_PROJECT_ID,
      VITE_RAZORPAY_KEY_ID: "rzp_test_abcdef123456",
    }),
  );
  assert.throws(
    () => assertReleaseConfig("staging", { VITE_RAZORPAY_KEY_ID: "rzp_live_abcdef123456" }),
    /LIVE/,
  );
});

test("staging refuses the production Firebase project id", () => {
  // Test keys alone do not make a staging build safe: pointing it at the
  // production project would read/write production Firestore and Auth.
  assert.throws(
    () =>
      assertReleaseConfig("staging", {
        VITE_FIREBASE_PROJECT_ID: PRODUCTION_PROJECT_ID,
        VITE_RAZORPAY_KEY_ID: "rzp_test_abcdef123456",
      }),
    /Staging[\s\S]*production/i,
  );
  // Surrounding whitespace must not slip past the exact comparison.
  assert.throws(
    () =>
      assertReleaseConfig("staging", {
        VITE_FIREBASE_PROJECT_ID: `  ${PRODUCTION_PROJECT_ID}  `,
        VITE_RAZORPAY_KEY_ID: "rzp_test_abcdef123456",
      }),
    /Staging[\s\S]*production/i,
  );
  // An empty/unset project id keeps its existing staging behaviour.
  for (const projectId of [undefined, "", STAGING_PROJECT_ID]) {
    assert.doesNotThrow(
      () =>
        assertReleaseConfig("staging", {
          VITE_FIREBASE_PROJECT_ID: projectId,
          VITE_RAZORPAY_KEY_ID: "rzp_test_abcdef123456",
        }),
      `${JSON.stringify(projectId)} must still pass a staging build`,
    );
  }
  // Development is not gated, so it may still point anywhere.
  assert.doesNotThrow(() =>
    assertReleaseConfig("development", { VITE_FIREBASE_PROJECT_ID: PRODUCTION_PROJECT_ID }),
  );
});

test("production still refuses non-production project ids after the staging change", () => {
  // The staging guard is additive: the production allowlist is unchanged.
  assert.throws(
    () =>
      assertReleaseConfig("production", {
        ...validProduction,
        VITE_FIREBASE_PROJECT_ID: STAGING_PROJECT_ID,
      }),
    /VITE_FIREBASE_PROJECT_ID/,
  );
  assert.doesNotThrow(() => assertReleaseConfig("production", validProduction));
});

test("development is never gated", () => {
  assert.doesNotThrow(() => assertReleaseConfig("development", {}));
});

// ---------------------------------------------------------------------------
// W11-R2-F5: .env.example shipped VITE_APP_ENV=production while its own footer
// called it a staging/dev template and its Firebase project id was the staging
// one. The two lines describe different backends, so a reader who copied the
// file believed it was production-shaped. The pairing is now pinned: the
// staging project id may only appear with a staging app env.
// ---------------------------------------------------------------------------

/** One `NAME=value` entry of the env template. */
function exampleValue(name) {
  const example = readFileSync(new URL("../.env.example", import.meta.url), "utf8");
  const match = new RegExp(`^${name}=(.*)$`, "m").exec(example);
  assert.ok(match, `.env.example must declare ${name}`);
  return match[1].trim();
}

test(".env.example pairs the staging project id with VITE_APP_ENV=staging", () => {
  const projectId = exampleValue("VITE_FIREBASE_PROJECT_ID");
  assert.equal(projectId, STAGING_PROJECT_ID, "the example ships the staging project");
  assert.equal(
    exampleValue("VITE_APP_ENV"),
    "staging",
    "the app env must agree with the staging backend, not claim production",
  );
  // Production refuses that pair, so the template cannot be mistaken for one.
  assert.throws(
    () =>
      assertReleaseConfig("production", {
        ...validProduction,
        VITE_FIREBASE_PROJECT_ID: projectId,
      }),
    /staging/i,
  );
});

// ---------------------------------------------------------------------------
// W12-R2-F2: .env.example paired VITE_APP_ENV=staging with a LIVE-key-looking
// Razorpay placeholder (rzp_live_...), so copying the template into a staging
// build failed with "Staging cannot use a Razorpay LIVE key" instead of the
// missing-config error the reader actually has. The placeholder is a TEST token
// now; the staging guard must accept it, and production must still refuse it.
// ---------------------------------------------------------------------------

test(".env.example's Razorpay placeholder is staging-safe, not a live key", () => {
  const key = exampleValue("VITE_RAZORPAY_KEY_ID");
  assert.ok(
    !key.startsWith("rzp_live_"),
    `the template ships VITE_APP_ENV=staging, so its key placeholder must not look live: ${key}`,
  );
  assert.match(key, /^rzp_test_/, "the placeholder must be an explicit TEST token");
  // A copied staging env must not trip the LIVE-key guard.
  assert.doesNotThrow(
    () => assertReleaseConfig("staging", { VITE_RAZORPAY_KEY_ID: key }),
    "a staging env copied from the template must not be rejected as LIVE",
  );
  // The production gate still refuses it (it is not a live key).
  assert.throws(
    () =>
      assertReleaseConfig("production", {
        ...validProduction,
        VITE_FIREBASE_PROJECT_ID: PRODUCTION_PROJECT_ID,
        VITE_RAZORPAY_KEY_ID: key,
      }),
    /VITE_RAZORPAY_KEY_ID/,
  );
});

// ---------------------------------------------------------------------------
// W30-R2-P3: the release guard only refused `localhost` plus .example/.invalid
// and non-HTTPS, so https://localhost., https://127.0.0.1, https://[::1],
// https://0.0.0.0 and https://user:pass@api.burgonomics.com passed a
// production build while prepare-native-config.mjs refused the same strings.
// Both guards now call the one predicate in scripts/production-url.mjs; these
// fixtures pin the union of refused forms for BOTH API base variables and
// prove the two guards agree with each other on every form.
//
// W31-R2-P3: WHATWG serializes IPv4-mapped IPv6 as hex groups
// (https://[::ffff:127.0.0.1] => [::ffff:7f00:1]), so the 127.* check never saw
// it; the mapped/unspecified/compatible loopbacks are refused fixtures now.
// This list is mirrored by the URL loop in prepare-native-config.test.mjs.
// ---------------------------------------------------------------------------

const PRODUCTION_API_BASE_FIXTURES = {
  refused: [
    "http://api.burgonomics.com",
    "https://localhost",
    "https://localhost.",
    "https://localhost..",
    "https://api.localhost",
    "https://127.0.0.1",
    "https://127.0.0.1.",
    "https://127.1",
    "https://[::1]",
    "https://[::]",
    "https://0.0.0.0",
    // IPv4-mapped loopback/unspecified: serialized as [::ffff:7f00:1] etc.
    "https://[::ffff:127.0.0.1]",
    "https://[::ffff:0.0.0.0]",
    "https://[::ffff:127.0.0.1]:5001",
    "https://[::ffff:127.0.0.2]",
    // The same mapped address spelled with all eight groups.
    "https://[0:0:0:0:0:ffff:127.0.0.1]",
    // Deprecated IPv4-compatible form, preserved as [::7f00:1].
    "https://[::127.0.0.1]",
    "https://api.example.com",
    "https://api.example",
    "https://api.invalid",
    // Wave 34: reserved DNS suffixes can never be a public API host.
    "https://api.foo.test",
    "https://foo.local",
    // Wave 36: private-use and special-use suffixes (RFC 6761/6762/8375/7686,
    // ICANN private-use reservation).
    "https://api.foo.internal",
    "https://foo.internal",
    "https://api.home.arpa",
    "https://home.arpa",
    "https://x.onion",
    // Wave 37: bare .arpa, .alt (RFC 9476) and single-label hosts (no dot,
    // not an IP literal) can never be a public API endpoint.
    "https://x.alt",
    "https://api.foo.alt",
    "https://api.foo.arpa",
    "https://api",
    // Wave 34: private, CGNAT and link-local IPv4 (WHATWG normalizes the quad).
    "https://10.0.0.5",
    "https://172.16.0.5",
    "https://172.31.255.255",
    "https://192.168.1.10",
    "https://169.254.169.254",
    "https://100.64.0.1",
    // Wave 34: unique-local and link-local IPv6, plus a mapped private IPv4.
    "https://[fd00::1]",
    "https://[fe80::1]",
    "https://[::ffff:10.0.0.5]",
    "https://user:password@api.burgonomics.com",
    "https://user@api.burgonomics.com",
    "https://:password@api.burgonomics.com",
    "",
  ],
  accepted: [
    "https://api.burgonomics.com",
    "https://api.burgonomics.com/payments",
    // A trailing dot is the fully qualified DNS form of the same real host.
    "https://api.burgonomics.com.",
    // Merely containing "example"/"localhost" is not itself a placeholder.
    "https://example-api.burgonomics.com/v1",
    "https://localhost-api.run.app",
    // Wave 34 boundaries: just outside each refused IPv4 range, and public IPv6.
    "https://172.15.0.1",
    "https://172.32.0.1",
    "https://100.63.0.1",
    "https://100.128.0.1",
    "https://[2001:4860:4860::8888]",
    // Wave 36 boundaries: words that only look reserved inside a public host,
    // and a public host beneath a reserved-looking label.
    "https://internal-api.burgonomics.com",
    "https://onion-api.burgonomics.com",
    "https://api.home.arpa.burgonomics.com",
    "https://alt-api.burgonomics.com",
  ],
};

test("production refuses every local, placeholder or credential-bearing API base for BOTH URL variables", () => {
  for (const url of PRODUCTION_API_BASE_FIXTURES.refused) {
    for (const name of ["VITE_API_BASE_URL", "VITE_PAYMENTS_API_BASE_URL"]) {
      assert.throws(
        () => assertReleaseConfig("production", { ...validProduction, [name]: url }),
        /HTTPS/,
        `${name}=${JSON.stringify(url)} must not pass a production build`,
      );
    }
  }
});

test("production still accepts real HTTPS API bases", () => {
  for (const url of PRODUCTION_API_BASE_FIXTURES.accepted) {
    assert.doesNotThrow(
      () =>
        assertReleaseConfig("production", {
          ...validProduction,
          VITE_API_BASE_URL: url,
          VITE_PAYMENTS_API_BASE_URL: url,
        }),
      `${url} must pass a production build`,
    );
  }
});

/** The CI-shaped MOBILE_PRODUCTION_ENV values the native preflight requires. */
const NATIVE_VALUES = {
  VITE_APP_ENV: "production",
  VITE_FIREBASE_API_KEY: "ci-public-key",
  VITE_FIREBASE_AUTH_DOMAIN: "ci.firebaseapp.com",
  VITE_FIREBASE_PROJECT_ID: "ci-project",
  VITE_FIREBASE_STORAGE_BUCKET: "ci-project.appspot.com",
  VITE_FIREBASE_MESSAGING_SENDER_ID: "123",
  VITE_FIREBASE_APP_ID: "1:123:web:abc",
  VITE_API_BASE_URL: "https://api.burgonomics.com",
};

const NATIVE_ANDROID_SECRET = Buffer.from(
  JSON.stringify({
    project_info: { project_id: "ci-project" },
    client: [{ client_info: { android_client_info: { package_name: "com.burgonomics" } } }],
  }),
).toString("base64");

function accepted(run) {
  try {
    run();
    return true;
  } catch {
    return false;
  }
}

test("the release guard and the native CLI agree on every API base fixture", () => {
  for (const url of [
    ...PRODUCTION_API_BASE_FIXTURES.refused,
    ...PRODUCTION_API_BASE_FIXTURES.accepted,
  ]) {
    const expected = isProductionApiUrl(url);
    assert.equal(
      accepted(() =>
        assertReleaseConfig("production", { ...validProduction, VITE_API_BASE_URL: url }),
      ),
      expected,
      `release guard must agree with the shared predicate for ${JSON.stringify(url)}`,
    );
    assert.equal(
      accepted(() =>
        prepareConfig(
          {
            MOBILE_PRODUCTION_ENV: JSON.stringify({ ...NATIVE_VALUES, VITE_API_BASE_URL: url }),
            GOOGLE_SERVICES_JSON_BASE64: NATIVE_ANDROID_SECRET,
          },
          "android",
        ),
      ),
      expected,
      `native CLI must agree with the shared predicate for ${JSON.stringify(url)}`,
    );
  }
});
