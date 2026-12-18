/**
 * The consent-notice version this build's privacy copy was published under.
 *
 * It lives in its own leaf module so both the wire client (`consentService`)
 * and the retry queue (`consentPending`) can name it without importing each
 * other, and so a test that partially mocks one of them cannot accidentally
 * hide the constant.
 *
 * Mirrors `CONSENT_NOTICE_VERSION` in
 * `functions/src/modules/consent/consent.ts`. The server's allowlist of accepted
 * versions is append-only specifically so a decision queued while offline and
 * flushed later still names the notice the customer actually saw. Bump this only
 * together with the Functions deploy that accepts the new version —
 * `tests/consent-copy-honesty.test.ts` pins the two values together when the
 * sibling `functions/` checkout is present.
 */
export const CONSENT_NOTICE_VERSION = "2026-12-14";
