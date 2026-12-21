// Unit + CLI tests for scripts/apply-android-origin.mjs.
//
// The script rewrites the cap-sync-generated Android capacitor.config.json so
// the production WebView origin is the Firebase-authorized
// https://burgonomics.web.app instead of https://localhost. These tests pin:
//   - other config keys (appId, webDir, plugins, existing server fields) survive,
//   - a second run changes nothing (no rewrite),
//   - fail-closed cases: missing file, invalid JSON, non-object, bad host, and
//     remote-URL mode (server.url) which must never be silently rewritten,
//   - the CLI on a temp fixture, including the idempotent re-run.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ANDROID_CONFIG_RELATIVE_PATH,
  PRODUCTION_ANDROID_HOST,
  applyAndroidOriginAt,
  applyAndroidOriginJson,
  parseArgs,
  validateHost,
} from "./apply-android-origin.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "scripts", "apply-android-origin.mjs");

const BASE_CONFIG = {
  appId: "com.burgonomics",
  appName: "BURGONOMICS",
  webDir: "dist/mobile",
  ios: { contentInset: "always" },
  android: { allowMixedContent: false },
  plugins: { SplashScreen: { launchAutoHide: false }, Haptics: {} },
};

/** A temp app root; the caller owns `dir` and must clean it up. */
function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "android-origin-"));
}

function writeConfig(root, config) {
  const file = path.join(root, ANDROID_CONFIG_RELATIVE_PATH);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof config === "string" ? config : JSON.stringify(config, null, 2));
  return file;
}

test("sets hostname and https scheme while preserving every other key", () => {
  const input = JSON.stringify({ ...BASE_CONFIG, server: { cleartext: false } }, null, 2);
  const { config, json, changed } = applyAndroidOriginJson(input);

  assert.equal(changed, true);
  assert.deepEqual(config.server, {
    cleartext: false,
    hostname: PRODUCTION_ANDROID_HOST,
    androidScheme: "https",
  });
  for (const [key, value] of Object.entries(BASE_CONFIG)) {
    assert.deepEqual(config[key], value, `${key} must be preserved verbatim`);
  }
  assert.deepEqual(JSON.parse(json), config);
  assert.ok(json.endsWith("\n"), "the written file keeps a trailing newline");
});

test("creates the server block when the cap-sync output has none", () => {
  const { config } = applyAndroidOriginJson(JSON.stringify(BASE_CONFIG));
  assert.deepEqual(config.server, {
    hostname: PRODUCTION_ANDROID_HOST,
    androidScheme: "https",
  });
});

test("is idempotent: an already-patched config reports no change (any key order)", () => {
  const once = applyAndroidOriginJson(JSON.stringify(BASE_CONFIG));
  const twice = applyAndroidOriginJson(once.json);
  assert.equal(twice.changed, false);
  assert.equal(twice.json, once.json, "a re-run must not rewrite the file");

  // Same values, different key order: semantically already set.
  const reordered = JSON.stringify({
    ...BASE_CONFIG,
    server: { androidScheme: "https", hostname: PRODUCTION_ANDROID_HOST },
  });
  assert.equal(applyAndroidOriginJson(reordered).changed, false);
});

test("repairs a stale scheme or host rather than treating it as configured", () => {
  for (const server of [
    { hostname: PRODUCTION_ANDROID_HOST, androidScheme: "http" },
    { hostname: "localhost", androidScheme: "https" },
  ]) {
    const { config, changed } = applyAndroidOriginJson(JSON.stringify({ ...BASE_CONFIG, server }));
    assert.equal(changed, true, JSON.stringify(server));
    assert.equal(config.server.hostname, PRODUCTION_ANDROID_HOST);
    assert.equal(config.server.androidScheme, "https");
  }
});

test("rejects remote URL mode (server.url) instead of rewriting it", () => {
  for (const url of ["https://example.com", "http://10.0.2.2:8100", "capacitor://localhost"]) {
    assert.throws(
      () => applyAndroidOriginJson(JSON.stringify({ ...BASE_CONFIG, server: { url } })),
      /server\.url|remote URL mode/,
      url,
    );
  }
  assert.throws(
    () => applyAndroidOriginJson(JSON.stringify({ ...BASE_CONFIG, server: { url: 42 } })),
    /non-string server\.url/,
  );
  // An empty url is not remote mode: it is preserved and patched.
  const { config } = applyAndroidOriginJson(
    JSON.stringify({ ...BASE_CONFIG, server: { url: "" } }),
  );
  assert.equal(config.server.url, "");
  assert.equal(config.server.hostname, PRODUCTION_ANDROID_HOST);
});

test("rejects invalid JSON and non-object documents", () => {
  assert.throws(() => applyAndroidOriginJson("{not json"), /not valid JSON/);
  for (const text of ["[]", "null", '"config"', "42", "true"]) {
    assert.throws(() => applyAndroidOriginJson(text), /must contain a JSON object/, text);
  }
});

test("rejects a non-object server entry", () => {
  assert.throws(
    () => applyAndroidOriginJson(JSON.stringify({ ...BASE_CONFIG, server: "https://x" })),
    /non-object "server"/,
  );
  assert.throws(
    () => applyAndroidOriginJson(JSON.stringify({ ...BASE_CONFIG, server: [] })),
    /non-object "server"/,
  );
});

test("accepts only the bare production hostname", () => {
  assert.equal(validateHost(PRODUCTION_ANDROID_HOST), PRODUCTION_ANDROID_HOST);
  assert.equal(validateHost("burgonomics.web.app"), "burgonomics.web.app");

  for (const host of [
    "localhost",
    "evil.example",
    "sub.burgonomics.web.app",
    "https://burgonomics.web.app",
    "burgonomics.web.app:443",
    "burgonomics.web.app/path",
    "BURGONOMICS.WEB.APP",
    " burgonomics.web.app",
    "",
    null,
    undefined,
  ]) {
    assert.throws(() => validateHost(host), undefined, JSON.stringify(host));
  }
  assert.throws(() => validateHost("https://evil.example"), /bare hostname/);
  assert.throws(() => validateHost("localhost"), /valid lowercase DNS hostname/);
  assert.throws(() => validateHost("evil.example"), /only burgonomics\.web\.app/);
});

test("applyAndroidOriginAt fails closed when the cap-sync output is missing", () => {
  const root = tempRoot();
  try {
    assert.throws(
      () => applyAndroidOriginAt({ root }),
      /capacitor\.config\.json is missing.*cap sync android/s,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("applyAndroidOriginAt writes once and does not write on the idempotent re-run", () => {
  const root = tempRoot();
  try {
    const file = writeConfig(root, BASE_CONFIG);
    const writes = [];
    const io = {
      root,
      write: (target, text) => {
        writes.push(target);
        fs.writeFileSync(target, text);
      },
    };
    const first = applyAndroidOriginAt(io);
    assert.equal(first.changed, true);
    assert.deepEqual(writes, [file]);
    const patched = fs.readFileSync(file, "utf8");
    assert.equal(JSON.parse(patched).server.hostname, PRODUCTION_ANDROID_HOST);

    const second = applyAndroidOriginAt(io);
    assert.equal(second.changed, false);
    assert.equal(writes.length, 1, "a second run must not write");
    assert.equal(fs.readFileSync(file, "utf8"), patched);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("parseArgs defaults to the production host and rejects unknown arguments", () => {
  assert.deepEqual(parseArgs([]), { root: process.cwd(), host: PRODUCTION_ANDROID_HOST });
  assert.equal(parseArgs(["--host", PRODUCTION_ANDROID_HOST]).host, PRODUCTION_ANDROID_HOST);
  assert.throws(() => parseArgs(["--horst", "x"]), /unknown argument/);
  assert.throws(() => parseArgs(["--host"]), /requires a value/);
  assert.throws(() => parseArgs(["--root", "--host", "x"]), /requires a value/);
});

test("CLI patches a temp fixture, is idempotent, and fails closed", () => {
  const root = tempRoot();
  try {
    writeConfig(root, { ...BASE_CONFIG, plugins: { Haptics: {} } });
    const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });

    const first = run("--root", root);
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /Updated/);
    const file = path.join(root, ANDROID_CONFIG_RELATIVE_PATH);
    const patched = fs.readFileSync(file, "utf8");
    assert.equal(JSON.parse(patched).server.hostname, PRODUCTION_ANDROID_HOST);
    assert.equal(JSON.parse(patched).server.androidScheme, "https");
    assert.deepEqual(JSON.parse(patched).plugins, { Haptics: {} });

    const second = run("--root", root);
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /Already set/);
    assert.equal(fs.readFileSync(file, "utf8"), patched, "second CLI run must not rewrite");

    const rejectedHost = run("--root", root, "--host", "evil.example");
    assert.notEqual(rejectedHost.status, 0);
    assert.match(rejectedHost.stderr, /only burgonomics\.web\.app/);
    assert.equal(fs.readFileSync(file, "utf8"), patched, "a rejected host must not touch the file");

    const emptyRoot = tempRoot();
    try {
      const missing = run("--root", emptyRoot);
      assert.notEqual(missing.status, 0);
      assert.match(missing.stderr, /cap sync android/);
    } finally {
      fs.rmSync(emptyRoot, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
