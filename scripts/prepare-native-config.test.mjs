import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertNoStaleLocalEnv, prepareConfig } from "./prepare-native-config.mjs";
test("missing CI environment secret fails without printing values", () => {
  assert.throws(() => prepareConfig({}, "android"), /MOBILE_PRODUCTION_ENV/);
});
test("staging config is refused by native production preparation", () => {
  assert.throws(
    () =>
      prepareConfig({ MOBILE_PRODUCTION_ENV: JSON.stringify({ VITE_APP_ENV: "staging" }) }, "ios"),
    /production/,
  );
});
test("unknown platform is rejected", () => {
  assert.throws(() => prepareConfig({}, "web"), /platform/);
});

const values = {
  VITE_APP_ENV: "production",
  VITE_FIREBASE_API_KEY: "ci-public-key",
  VITE_FIREBASE_AUTH_DOMAIN: "ci.firebaseapp.com",
  VITE_FIREBASE_PROJECT_ID: "ci-project",
  VITE_FIREBASE_STORAGE_BUCKET: "ci-project.appspot.com",
  VITE_FIREBASE_MESSAGING_SENDER_ID: "123",
  VITE_FIREBASE_APP_ID: "1:123:web:abc",
  VITE_API_BASE_URL: "https://api.burgonomics.com",
  VITE_API_BASE: "https://api.burgonomics.com",
};
function appleSecret(bundle, project = "ci-project", overrides = {}) {
  const fields = {
    BUNDLE_ID: bundle,
    PROJECT_ID: project,
    // B9: a real GoogleService-Info.plist always carries these; a fixture that
    // omits them is the incomplete-file case the guard now refuses.
    API_KEY: "ci-apple-key",
    GCM_SENDER_ID: "123",
    GOOGLE_APP_ID: "1:123:ios:abc",
    ...overrides,
  };
  const body = Object.entries(fields)
    .filter(([, v]) => v !== null)
    .map(([k, v]) => `<key>${k}</key><string>${v}</string>`)
    .join("");
  return Buffer.from(`<plist><dict>${body}</dict></plist>`).toString("base64");
}
test("Apple plist missing API_KEY, GCM_SENDER_ID or GOOGLE_APP_ID fails closed (B9)", () => {
  for (const key of ["API_KEY", "GCM_SENDER_ID", "GOOGLE_APP_ID"]) {
    assert.throws(
      () =>
        prepareConfig(
          {
            MOBILE_PRODUCTION_ENV: JSON.stringify(values),
            GOOGLE_SERVICE_INFO_PLIST_BASE64: appleSecret("com.burgonomics", "ci-project", {
              [key]: null,
            }),
          },
          "ios",
        ),
      new RegExp(`missing or unresolved:.*${key}`),
      `a plist without ${key} must not pass the production preflight`,
    );
  }
  // An unresolved Xcode placeholder is not a value either.
  assert.throws(
    () =>
      prepareConfig(
        {
          MOBILE_PRODUCTION_ENV: JSON.stringify(values),
          GOOGLE_SERVICE_INFO_PLIST_BASE64: appleSecret("com.burgonomics", "ci-project", {
            API_KEY: "$(API_KEY)",
          }),
        },
        "ios",
      ),
    /missing or unresolved/,
  );
});
test("matching Apple config emits separate dotenv lines", () => {
  const result = prepareConfig(
    {
      MOBILE_PRODUCTION_ENV: JSON.stringify(values),
      GOOGLE_SERVICE_INFO_PLIST_BASE64: appleSecret("com.burgonomics"),
    },
    "ios",
  );
  assert.ok(result.dotenv.split("\n").length > 6);
});
test("Apple bundle matching is exact, not wildcard regex", () => {
  assert.throws(
    () =>
      prepareConfig(
        {
          MOBILE_PRODUCTION_ENV: JSON.stringify(values),
          GOOGLE_SERVICE_INFO_PLIST_BASE64: appleSecret("comXburgonomics"),
        },
        "ios",
      ),
    /bundle|project/,
  );
});
test("Apple project must match web project", () => {
  assert.throws(
    () =>
      prepareConfig(
        {
          MOBILE_PRODUCTION_ENV: JSON.stringify(values),
          GOOGLE_SERVICE_INFO_PLIST_BASE64: appleSecret("com.burgonomics", "different-project"),
        },
        "ios",
      ),
    /bundle|project/,
  );
});

function androidEnv(overrides = {}, packageName = "com.burgonomics", project = "ci-project") {
  return {
    MOBILE_PRODUCTION_ENV: JSON.stringify({ ...values, ...overrides }),
    GOOGLE_SERVICES_JSON_BASE64: Buffer.from(
      JSON.stringify({
        project_info: { project_id: project },
        client: [{ client_info: { android_client_info: { package_name: packageName } } }],
      }),
    ).toString("base64"),
  };
}

test("matching Android project and package emit the exact native config and dotenv", () => {
  const env = androidEnv();
  const result = prepareConfig(env, "android");
  assert.equal(result.nativePath, "android/app/google-services.json");
  assert.equal(
    result.native,
    Buffer.from(env.GOOGLE_SERVICES_JSON_BASE64, "base64").toString("utf8"),
  );
  assert.ok(result.dotenv.includes('VITE_API_BASE_URL="https://api.burgonomics.com"\n'));
});

test("Android package matching is exact and project must match web config", () => {
  assert.throws(
    () => prepareConfig(androidEnv({}, "comXburgonomics"), "android"),
    /project\/package mismatch/,
  );
  assert.throws(
    () => prepareConfig(androidEnv({}, "com.burgonomics", "other-project"), "android"),
    /project\/package mismatch/,
  );
});

test("missing or malformed Android native JSON fails closed", () => {
  const env = androidEnv();
  assert.throws(
    () => prepareConfig({ ...env, GOOGLE_SERVICES_JSON_BASE64: "" }, "android"),
    /Missing.*GOOGLE_SERVICES/,
  );
  assert.throws(
    () =>
      prepareConfig(
        { ...env, GOOGLE_SERVICES_JSON_BASE64: Buffer.from("{").toString("base64") },
        "android",
      ),
    /valid JSON/,
  );
});

// These refused forms mirror PRODUCTION_API_BASE_FIXTURES.refused in
// release-config.test.mjs (W31-R2-P3: WHATWG serializes IPv4-mapped IPv6 as hex
// groups, so [::ffff:127.0.0.1] must be refused as the loopback it is).
for (const url of [
  "http://api.burgonomics.com",
  "https://localhost",
  "https://localhost.",
  "https://127.0.0.1",
  "https://127.0.0.1.",
  "https://127.1",
  "https://[::1]",
  "https://[::]",
  "https://0.0.0.0",
  "https://[::ffff:127.0.0.1]",
  "https://[::ffff:0.0.0.0]",
  "https://[::ffff:127.0.0.1]:5001",
  "https://[::ffff:127.0.0.2]",
  "https://[0:0:0:0:0:ffff:127.0.0.1]",
  "https://[::127.0.0.1]",
  "https://api.example.com",
  "https://api.invalid",
  "https://api.foo.test",
  "https://foo.local",
  "https://api.foo.internal",
  "https://foo.internal",
  "https://api.home.arpa",
  "https://home.arpa",
  "https://x.onion",
  "https://x.alt",
  "https://api.foo.alt",
  "https://api.foo.arpa",
  "https://api",
  "https://10.0.0.5",
  "https://172.16.0.5",
  "https://172.31.255.255",
  "https://192.168.1.10",
  "https://169.254.169.254",
  "https://100.64.0.1",
  "https://[fd00::1]",
  "https://[fe80::1]",
  "https://[::ffff:10.0.0.5]",
  "https://user:password@api.burgonomics.com",
  "https://user@api.burgonomics.com",
  "https://localhost..",
  "https://api.example.com...",
]) {
  test(`production API refuses local, placeholder or credential-bearing URL: ${url}`, () => {
    assert.throws(
      () => prepareConfig(androidEnv({ VITE_API_BASE_URL: url }), "android"),
      /Production API/,
    );
    assert.throws(
      () =>
        prepareConfig(
          {
            ...androidEnv({ VITE_API_BASE_URL: url }),
            GOOGLE_SERVICE_INFO_PLIST_BASE64: appleSecret("com.burgonomics"),
          },
          "ios",
        ),
      /Production API/,
    );
  });
}

test("real HTTPS hosts are not rejected for merely containing example or localhost", () => {
  for (const url of ["https://example-api.burgonomics.com/v1", "https://localhost-api.run.app"]) {
    assert.equal(
      prepareConfig(androidEnv({ VITE_API_BASE_URL: url }), "android").nativePath,
      "android/app/google-services.json",
    );
  }
});

test("dotenv syntax refuses newline, interpolation, invalid keys and non-string values", () => {
  for (const overrides of [
    { VITE_EXTRA: "one\ntwo" },
    { VITE_EXTRA: "$TOKEN" },
    { invalid_key: "x" },
    { VITE_EXTRA: 42 },
  ]) {
    assert.throws(
      () => prepareConfig(androidEnv(overrides), "android"),
      /unsupported key\/value syntax/,
    );
  }
});

// ---------------------------------------------------------------------------
// W28-R2-P3-1: the CLI validated MOBILE_PRODUCTION_ENV and then wrote
// .env.production and .env without looking at .env.production.local/.env.local,
// which Vite loads FIRST. A stale local file therefore substituted its old live
// key/URL after a successful preflight. The CLI now refuses before writing.
// ---------------------------------------------------------------------------

const CLI = fileURLToPath(new URL("./prepare-native-config.mjs", import.meta.url));
const OUTPUT_FILES = [".env.production", join("android", "app", "google-services.json")];

function tempWorkspace(t) {
  const dir = mkdtempSync(join(tmpdir(), "prepare-native-config-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runCli(cwd, env) {
  return spawnSync(process.execPath, [CLI, "android"], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

test("assertNoStaleLocalEnv refuses exactly the Vite higher-priority files", () => {
  assert.doesNotThrow(() => assertNoStaleLocalEnv((file) => file === ".env.sweep"));
  for (const poison of [".env.local", ".env.production.local"]) {
    assert.throws(
      () => assertNoStaleLocalEnv((file) => file === poison),
      new RegExp(poison.replace(/\./g, "\\.")),
      `${poison} must be refused by name`,
    );
  }
  assert.throws(
    () => assertNoStaleLocalEnv(() => true),
    /\.env\.production\.local, \.env\.local/,
    "both files must be named when both exist",
  );
});

test("CLI writes the validated config when no higher-priority local env file exists", (t) => {
  const dir = tempWorkspace(t);
  mkdirSync(join(dir, "android", "app"), { recursive: true });
  const developerEnv = "MINE=kept\n";
  writeFileSync(join(dir, ".env"), developerEnv);
  const env = androidEnv();
  const result = runCli(dir, env);
  assert.equal(result.status, 0, result.stderr);
  const dotenv = readFileSync(join(dir, ".env.production"), "utf8");
  assert.equal(
    readFileSync(join(dir, ".env"), "utf8"),
    developerEnv,
    "the developer's .env must not be overwritten",
  );
  assert.ok(dotenv.includes('VITE_API_BASE_URL="https://api.burgonomics.com"\n'));
  assert.equal(
    readFileSync(join(dir, "android", "app", "google-services.json"), "utf8"),
    Buffer.from(env.GOOGLE_SERVICES_JSON_BASE64, "base64").toString("utf8"),
  );
  // Only the fact of validation is printed, never a value.
  for (const value of ["ci-public-key", "https://api.burgonomics.com"]) {
    assert.ok(!result.stdout.includes(value), `stdout must not echo ${value}`);
    assert.ok(!result.stderr.includes(value), `stderr must not echo ${value}`);
  }
});

for (const poison of [".env.local", ".env.production.local"]) {
  test(`CLI refuses to write while ${poison} exists, before touching any file`, (t) => {
    const dir = tempWorkspace(t);
    mkdirSync(join(dir, "android", "app"), { recursive: true });
    const sentinel = `VITE_API_BASE_URL="https://stale.invalid"\nPOISON=${poison}\n`;
    writeFileSync(join(dir, poison), sentinel);
    const result = runCli(dir, androidEnv());
    assert.equal(result.status, 1, "a stale local env file must fail the CLI closed");
    assert.match(result.stderr, new RegExp(poison.replace(/\./g, "\\.")));
    assert.match(result.stderr, /\.env\.local/);
    assert.match(result.stderr, /\.env\.production\.local/);
    for (const written of OUTPUT_FILES) {
      assert.equal(
        existsSync(join(dir, written)),
        false,
        `${written} must not be created when ${poison} shadows it`,
      );
    }
    assert.equal(readFileSync(join(dir, poison), "utf8"), sentinel, "the poison stays untouched");
  });
}
