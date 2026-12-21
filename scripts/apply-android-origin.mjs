// Production Android WebView origin patch (signed release lanes only).
//
// Firebase Phone Auth / reCAPTCHA only accepts the project's authorized
// domains. The Capacitor Android WebView serves the bundled app from
// https://localhost by default, and localhost is NOT on the production list
// (the deployed shell is https://burgonomics.web.app). Capacitor 8 supports
// server.hostname + server.androidScheme, so pointing the WebView's ORIGIN at
// the authorized host fixes auth without moving the assets: they stay bundled
// in the APK/AAB and are still served locally by the WebView.
//
// This script rewrites only the generated
// android/app/src/main/assets/capacitor.config.json, AFTER
// `npx cap sync android` regenerates it from capacitor.config.ts. It
// deliberately does not touch the shared capacitor.config.ts: the iOS shell
// and the staging lanes keep the default origin, and only the production
// Android release lanes invoke this patch.
//
// It fails closed when the generated config is missing (run cap sync first),
// is not a JSON object, or already declares server.url (remote-URL mode must
// never be silently rewritten into a local origin).
//
// Usage: node scripts/apply-android-origin.mjs [--root <app-root>] [--host <host>]
//   --root  app root that contains android/ (default: current directory)
//   --host  WebView origin host (default and ONLY accepted value:
//           burgonomics.web.app, the production Firebase authorized domain)
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const PRODUCTION_ANDROID_HOST = "burgonomics.web.app";
export const ANDROID_CONFIG_RELATIVE_PATH = path.join(
  "android",
  "app",
  "src",
  "main",
  "assets",
  "capacitor.config.json",
);

// A bare DNS hostname: labels of [a-z0-9-] (no leading/trailing hyphen), a
// dotted suffix, no scheme, port, path or whitespace.
const HOSTNAME_PATTERN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/**
 * Validate a WebView origin host. Only the production host is authorized:
 * Firebase rejects every other origin, so accepting one here would just move
 * the auth failure to a real device.
 * @param {string} host
 * @returns {string} the validated host
 */
export function validateHost(host) {
  if (typeof host !== "string" || host.length === 0 || host.trim() !== host) {
    throw new Error(`host must be a non-empty bare hostname, got ${JSON.stringify(host)}`);
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(host) || /[/:?#@\s]/.test(host)) {
    throw new Error(
      `host must be a bare hostname (no scheme, port or path), got ${JSON.stringify(host)}`,
    );
  }
  if (!HOSTNAME_PATTERN.test(host)) {
    throw new Error(`host is not a valid lowercase DNS hostname: ${JSON.stringify(host)}`);
  }
  if (host !== PRODUCTION_ANDROID_HOST) {
    throw new Error(
      `refusing WebView origin host ${JSON.stringify(host)}: only ${PRODUCTION_ANDROID_HOST} ` +
        "is authorized for the production Firebase project",
    );
  }
  return host;
}

/**
 * Apply the production origin to the parsed cap-sync output.
 * @param {string} text raw capacitor.config.json contents
 * @param {{ host?: string }} [options]
 * @returns {{ config: object, json: string, changed: boolean }}
 */
export function applyAndroidOriginJson(text, { host = PRODUCTION_ANDROID_HOST } = {}) {
  const allowed = validateHost(host);

  let config;
  try {
    config = JSON.parse(String(text));
  } catch {
    throw new Error(`${ANDROID_CONFIG_RELATIVE_PATH} is not valid JSON`);
  }
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    throw new Error(`${ANDROID_CONFIG_RELATIVE_PATH} must contain a JSON object`);
  }

  const server = config.server;
  if (
    server !== undefined &&
    (server === null || typeof server !== "object" || Array.isArray(server))
  ) {
    throw new Error(
      `${ANDROID_CONFIG_RELATIVE_PATH} has a non-object "server" entry; refusing to rewrite it`,
    );
  }
  if (server && Object.hasOwn(server, "url") && typeof server.url !== "string") {
    throw new Error(
      `${ANDROID_CONFIG_RELATIVE_PATH} has a non-string server.url; refusing to rewrite it`,
    );
  }
  if (server && typeof server.url === "string" && server.url.trim() !== "") {
    throw new Error(
      `${ANDROID_CONFIG_RELATIVE_PATH} declares server.url (remote URL mode); refusing to ` +
        "silently rewrite a remote WebView origin into a local one",
    );
  }

  const alreadyConfigured =
    server !== undefined && server.hostname === allowed && server.androidScheme === "https";
  const config_ = {
    ...config,
    server: { ...(server ?? {}), hostname: allowed, androidScheme: "https" },
  };
  return {
    config: config_,
    json: `${JSON.stringify(config_, null, 2)}\n`,
    changed: !alreadyConfigured,
  };
}

/**
 * Apply the patch to a file on disk. Writes only when a value actually changes,
 * so a re-run on an already-patched config is a no-op.
 * @param {{
 *   root?: string,
 *   host?: string,
 *   read?: (file: string) => string,
 *   write?: (file: string, text: string) => void,
 * }} [options]
 * @returns {{ path: string, changed: boolean }}
 */
export function applyAndroidOriginAt({
  root = process.cwd(),
  host = PRODUCTION_ANDROID_HOST,
  read = (file) => readFileSync(file, "utf8"),
  write = (file, text) => writeFileSync(file, text),
} = {}) {
  const file = path.join(root, ANDROID_CONFIG_RELATIVE_PATH);
  let text;
  try {
    text = read(file);
  } catch (error) {
    if (error && error.code === "ENOENT") {
      throw new Error(
        `${ANDROID_CONFIG_RELATIVE_PATH} is missing under ${root}: run "npx cap sync android" first`,
      );
    }
    throw error;
  }
  const { json, changed } = applyAndroidOriginJson(text, { host });
  if (changed) write(file, json);
  return { path: file, changed };
}

/**
 * Parse the CLI arguments. Unknown arguments fail closed: a typo must not
 * silently fall back to the production default when the caller meant something.
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const options = { root: process.cwd(), host: PRODUCTION_ANDROID_HOST };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument !== "--root" && argument !== "--host") {
      throw new Error(
        `unknown argument ${JSON.stringify(argument)}; ` +
          "usage: node scripts/apply-android-origin.mjs [--root <app-root>] [--host <host>]",
      );
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`${argument} requires a value`);
    }
    options[argument.slice(2)] = value;
    index += 1;
  }
  return options;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const options = parseArgs(process.argv.slice(2));
    const result = applyAndroidOriginAt(options);
    console.log(
      `${result.changed ? "Updated" : "Already set:"} Android WebView origin to ` +
        `https://${PRODUCTION_ANDROID_HOST} in ${ANDROID_CONFIG_RELATIVE_PATH}`,
    );
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  }
}
