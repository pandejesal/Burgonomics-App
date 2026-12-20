/**
 * The one production API host rule, shared by both production guards:
 *
 * - `scripts/release-config.ts` (the Vite build guard for
 *   VITE_API_BASE_URL / VITE_PAYMENTS_API_BASE_URL), and
 * - `scripts/prepare-native-config.mjs` (the native release preflight for
 *   MOBILE_PRODUCTION_ENV's VITE_API_BASE_URL).
 *
 * It lives in plain ESM so the `.mjs` CLI imports it directly and the `.ts`
 * guard imports it through Node's type stripping: one implementation, no build
 * step, and no way for the two guards to drift apart again (W30-R2: the build
 * guard accepted https://localhost., https://127.0.0.1, https://[::1],
 * https://0.0.0.0 and credentialed URLs that the native CLI already refused).
 *
 * A production API base must be HTTPS, carry no URL credentials, and point at
 * a real host. Trailing dots are stripped before comparing: DNS treats
 * `localhost.` as the fully qualified form of `localhost`, so `https://localhost.`
 * is exactly as local as `https://localhost`.
 */
export function isProductionApiUrl(value) {
  let url;
  try {
    url = new URL(value ?? "");
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  // Credentials in the URL would be shipped in the bundle and sent on every
  // request; production uses header-based auth instead.
  if (url.username || url.password) return false;
  const host = url.hostname.replace(/\.+$/, "").toLowerCase();
  if (!host) return false;
  // `[::]`/`[::1]` keep their brackets in URL.hostname; IPv4 is normalized
  // (https://127.1 becomes 127.0.0.1), so one 127.* check covers the loopbacks.
  const placeholderHost =
    /(^|\.)(?:localhost|example(?:\.(?:com|org|net))?)$/.test(host) ||
    /^127\./.test(host) ||
    ["0.0.0.0", "[::]", "[::1]"].includes(host) ||
    host === "invalid" ||
    host.endsWith(".invalid");
  return !placeholderHost;
}
