/**
 * Sanitizes a redirect URL to prevent Open Redirect vulnerabilities.
 * Ensures the target is a same-app absolute path (single leading `/`) and
 * rejects anything that could be reinterpreted as an external/protocol URL
 * after decoding: control/whitespace characters, backslashes, encoded
 * separators (`%2f`/`%5c`), dot segments (`.`/`..`, raw or encoded), and
 * protocol-relative forms (`//evil`, `/%2fevil`).
 *
 * Auth screens are never valid redirect targets (`/auth/login`, `/auth/otp`
 * and anything nested under them): bouncing a freshly authenticated user
 * back onto the login/OTP screens loops or strands them.
 *
 * @param url The raw search parameter redirect URL
 * @param fallback The safe fallback route if validation fails
 */

const AUTH_LOOP_PATHS = ["/auth/login", "/auth/otp"] as const;

function isSafeAppPath(url: string): boolean {
  if (!url || typeof url !== "string") return false;
  // Raw form: single leading slash only, no whitespace/control/backslash
  // anywhere (browsers strip tabs/newlines and treat `\` as `/`).
  if (!url.startsWith("/") || url.startsWith("//")) return false;
  // eslint-disable-next-line no-control-regex -- rejecting control characters is the security check
  if (/[\u0000-\u001F\u007F\s\\]/.test(url)) return false;

  const rawPath = url.split(/[?#]/)[0] ?? "";
  // Encoded separators in the path would reappear as `/` or `\` after one
  // decode downstream (router, proxy, WebView): refuse them outright.
  if (/%2f|%5c/i.test(rawPath)) return false;
  // Dot segments, raw or percent-encoded (`%2e`, `.%2e`, `%2e%2e`, …).
  if (rawPath.split("/").some((segment) => /^\.+$/.test(decodeSegment(segment)))) return false;

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(rawPath);
  } catch {
    return false;
  }
  if (decodedPath.startsWith("//") || decodedPath.includes("\\")) return false;
  // Double-encoding (`%252f`): after one decode an encoded separator must
  // not still be lurking in the path for a second decode downstream.
  if (/%2f|%5c/i.test(decodedPath)) return false;
  // eslint-disable-next-line no-control-regex -- rejecting control characters is the security check
  if (/[\u0000-\u001F\u007F\s]/.test(decodedPath)) return false;
  if (decodedPath.split("/").some((segment) => segment === "." || segment === "..")) return false;

  const normalized = decodedPath.length > 1 ? decodedPath.replace(/\/+$/, "") : decodedPath;
  if (AUTH_LOOP_PATHS.some((path) => normalized === path || normalized.startsWith(`${path}/`))) {
    return false;
  }
  return true;
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function sanitizeRedirectUrl(url: string | undefined | null, fallback = "/home"): string {
  if (typeof url === "string" && isSafeAppPath(url)) return url;
  // An empty fallback is a "no navigation" sentinel used by boot/link
  // handling; preserve it. A hostile non-empty fallback degrades to /home.
  if (fallback === "") return fallback;
  return isSafeAppPath(fallback) ? fallback : "/home";
}
