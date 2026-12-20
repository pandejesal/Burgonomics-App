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

/**
 * Expand a WHATWG-serialized IPv6 address (no brackets) into its eight 16-bit
 * groups. WHATWG always emits lowercase hex groups with a single `::` run, so
 * anything else returns null and the caller treats it as a normal host.
 */
function ipv6Groups(address) {
  const halves = address.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const groups =
    halves.length === 2
      ? [...head, ...Array(8 - head.length - tail.length).fill("0"), ...tail]
      : head;
  if (groups.length !== 8) return null;
  const values = groups.map((group) =>
    /^[0-9a-f]{1,4}$/.test(group) ? Number.parseInt(group, 16) : Number.NaN,
  );
  return values.some(Number.isNaN) ? null : values;
}

/**
 * True for the bracketed IPv6 hosts that still reach this machine: `::`, `::1`,
 * and the IPv4-mapped (`::ffff:<ipv4>`) or IPv4-compatible (`::<ipv4>`) forms
 * of loopback/unspecified. WHATWG serializes `https://[::ffff:127.0.0.1]` as
 * `[::ffff:7f00:1]`, so the dotted IPv4 literals checked for IPv4 hosts never
 * appear here; rebuild the embedded IPv4 from the last two groups instead.
 */
function isPlaceholderIpv6Host(host) {
  if (!host.startsWith("[") || !host.endsWith("]")) return false;
  const groups = ipv6Groups(host.slice(1, -1));
  if (!groups) return false;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  // Only addresses whose top 80 bits are zero embed an IPv4 address.
  if (g0 || g1 || g2 || g3 || g4) return false;
  if (g5 === 0 && g6 === 0 && g7 <= 1) return true; // :: and ::1
  if (g5 !== 0 && g5 !== 0xffff) return false; // neither mapped nor compatible
  const ipv4 = [g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff];
  return ipv4[0] === 127 || ipv4.every((octet) => octet === 0);
}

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
  // IPv4 is normalized by WHATWG (https://127.1 becomes 127.0.0.1), so one
  // 127.* check covers its loopbacks; IPv6 stays bracketed and is expanded by
  // isPlaceholderIpv6Host (https://[::ffff:127.0.0.1] => [::ffff:7f00:1]).
  const placeholderHost =
    /(^|\.)(?:localhost|example(?:\.(?:com|org|net))?)$/.test(host) ||
    /^127\./.test(host) ||
    host === "0.0.0.0" ||
    isPlaceholderIpv6Host(host) ||
    host === "invalid" ||
    host.endsWith(".invalid");
  return !placeholderHost;
}
