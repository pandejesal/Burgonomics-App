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
 * a real, publicly routable host. Trailing dots are stripped before comparing:
 * DNS treats `localhost.` as the fully qualified form of `localhost`, so
 * `https://localhost.` is exactly as local as `https://localhost`.
 *
 * Non-public hosts are refused by address, not by name alone: loopback,
 * unspecified, private (RFC 1918), carrier-grade NAT (100.64/10), link-local
 * (169.254/16, fe80::/10), unique-local (fc00::/7) and the reserved `.test`
 * (RFC 6761), `.local` (RFC 6762 mDNS), `.internal` (ICANN private-use
 * reservation), `.arpa` (RFC 3172, including `.home.arpa` RFC 8375), `.onion`
 * (RFC 7686) and `.alt` (RFC 9476) DNS suffixes can never be a production API
 * endpoint. A single-label host such as `api` is refused too: with no dot it
 * can only resolve through local search domains, unless it is an IP literal.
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

/** The four decimal octets of a WHATWG-normalized IPv4 host, or null. */
function ipv4Octets(host) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return null;
  const octets = match.slice(1).map(Number);
  return octets.every((octet) => octet <= 255) ? octets : null;
}

/**
 * True for IPv4 space that can never be a public API endpoint: unspecified
 * (0.0.0.0/8), private (10/8, 172.16/12, 192.168/16), carrier-grade NAT
 * (100.64/10), loopback (127/8) and link-local (169.254/16).
 */
function isNonPublicIpv4([a, b]) {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

/**
 * True for bracketed IPv6 hosts that cannot be public: `::`, `::1`, unique-local
 * `fc00::/7`, link-local `fe80::/10`, the deprecated site-local `fec0::/10`, and
 * the IPv4-mapped (`::ffff:<ipv4>`) or IPv4-compatible (`::<ipv4>`) forms whose
 * embedded IPv4 is itself non-public. WHATWG serializes
 * `https://[::ffff:127.0.0.1]` as `[::ffff:7f00:1]`, so the dotted IPv4 literals
 * checked for IPv4 hosts never appear here; rebuild the embedded IPv4 from the
 * last two groups instead. Public IPv6 (e.g. [2001:4860:4860::8888]) stays valid.
 */
function isNonPublicIpv6Host(host) {
  if (!host.startsWith("[") || !host.endsWith("]")) return false;
  const groups = ipv6Groups(host.slice(1, -1));
  if (!groups) return false;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  // :: and ::1 (unspecified / loopback).
  if (g7 <= 1 && groups.slice(0, 7).every((group) => group === 0)) return true;
  // Unique-local (fc00::/7), link-local (fe80::/10), site-local (fec0::/10).
  if ((g0 & 0xfe00) === 0xfc00) return true;
  if ((g0 & 0xffc0) === 0xfe80) return true;
  if ((g0 & 0xffc0) === 0xfec0) return true;
  // Only addresses whose top 80 bits are zero embed an IPv4 address.
  if (g0 || g1 || g2 || g3 || g4) return false;
  if (g5 !== 0 && g5 !== 0xffff) return false; // neither mapped nor compatible
  const ipv4 = [g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff];
  return isNonPublicIpv4(ipv4);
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
  // IPv4 is normalized by WHATWG (https://127.1 becomes 127.0.0.1), so parsing
  // the dotted quad covers every spelling of a private/loopback range.
  const ipv4 = ipv4Octets(host);
  // A single-label hostname cannot be a public API endpoint: it only resolves
  // through local search domains. Parsed IPv4 literals are dotted quads, and
  // URL.hostname brackets IPv6 literals like `[2606:...]`, so both pass.
  const bracketedIpv6 = host.startsWith("[") && host.endsWith("]");
  if (!host.includes(".") && ipv4 === null && !bracketedIpv6) return false;
  const placeholderHost =
    /(^|\.)(?:localhost|example(?:\.(?:com|org|net))?)$/.test(host) ||
    // Reserved DNS suffixes: .test (RFC 6761), .local (RFC 6762 mDNS),
    // .internal (ICANN private-use reservation), .arpa (RFC 3172; covers
    // .home.arpa RFC 8375), .onion (RFC 7686) and .alt (RFC 9476).
    /(^|\.)(?:test|local|internal|arpa|onion|alt)$/.test(host) ||
    (ipv4 !== null && isNonPublicIpv4(ipv4)) ||
    isNonPublicIpv6Host(host) ||
    host === "invalid" ||
    host.endsWith(".invalid");
  return !placeholderHost;
}
