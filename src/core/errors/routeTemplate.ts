/**
 * Route templating for diagnostics.
 *
 * Error reports must never carry raw route paths: a path segment such as
 * `/orders/ord_abc123` or `/users/u1` is an identifier that ends up in a
 * support ticket, a beacon payload or a console line. This module replaces
 * identifier-like segments with `:id` so diagnostics keep their shape
 * (`/orders/:id`) without their values.
 *
 * Segments that look like identifiers:
 * - pure numbers (`/orders/12345`)
 * - UUIDs and 24-hex Mongo ids
 * - explicit id prefixes (`ord_…`, `u1`, `ticket-…`, `user-…`, …)
 * - any other segment that contains a digit (short codes such as `A1B2C3`);
 *   static words never contain digits in this app's routes, so erring toward
 *   redaction here cannot leak — at worst a slug reads as `:id`.
 * - long opaque base62 tokens (16+ alphanumeric characters): a digitless
 *   Firestore auto-id is exactly 20 such characters, so the digit heuristic
 *   alone used to leak it. Static route words are short or hyphenated.
 *
 * Already-templated segments (`:id`, `{$id}`) match none of these and are kept.
 *
 * Query strings and hashes are dropped entirely: they routinely carry
 * search text, tokens and deep-link parameters.
 */

/** Matches a UUID (`123e4567-e89b-12d3-a456-426614174000`). */
const UUID_SEGMENT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Matches a 24-hex Mongo-style id. */
const MONGO_ID_SEGMENT = /^[0-9a-f]{24}$/i;

/**
 * Matches segments with an explicit id prefix: `ord_abc123`, `u1`,
 * `ticket-ABC123`, `user-u42`, `address-9fK2`, …
 */
const PREFIXED_ID_SEGMENT =
  /^(ord_|u\d|ticket[-_]|order[-_]|user[-_]|users[-_]|address[-_]|store[-_]|branch[-_])/i;

/**
 * A long opaque all-alphanumeric token. Firestore auto-ids are 20 base62
 * characters and may contain no digit at all, so length is the signal that
 * cannot be evaded by an id algorithm. Static route words are short or
 * hyphenated, so they do not match.
 */
const OPAQUE_ID_SEGMENT = /^[A-Za-z0-9]{16,}$/;

/**
 * Replaces identifier-like segments of `path` with `:id` and drops any
 * query string or hash. Never throws: an unparseable input yields `/`.
 */
export function templateRoutePath(path: unknown): string {
  if (typeof path !== "string" || path.length === 0) return "/";
  const withoutQuery = path.split(/[?#]/, 1)[0] ?? "";
  const segments = withoutQuery.split("/").filter((segment) => segment.length > 0);
  const templated = segments.map((segment) => {
    if (
      /^\d+$/.test(segment) ||
      UUID_SEGMENT.test(segment) ||
      MONGO_ID_SEGMENT.test(segment) ||
      PREFIXED_ID_SEGMENT.test(segment) ||
      OPAQUE_ID_SEGMENT.test(segment) ||
      (segment.length >= 4 && /\d/.test(segment))
    ) {
      return ":id";
    }
    return segment;
  });
  return `/${templated.join("/")}`;
}
