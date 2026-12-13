import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { transformSync } from "esbuild";
import { describe, expect, it, vi } from "vitest";
import { GENERIC_ERROR_MESSAGE, toUserMessage } from "../src/core/errors/userMessages";

/**
 * The /offers promo mapper is module-private, so this suite executes its exact
 * shipped source (curated set + decision) with the REAL shared mapper injected
 * instead of reimplementing the allow-list in the test. Both coupon entry
 * points must surface the server's authority copy for a transient coupon-usage
 * outage; only unknown codes may fall back to generic text.
 */
const OFFERS_PATH = resolve(process.cwd(), "src/routes/offers.tsx");
const offersSource = readFileSync(OFFERS_PATH, "utf8");
const mapperStart = offersSource.indexOf("const CURATED_PROMO_CODES");
const constsEnd = offersSource.indexOf("function OffersFilteredEmpty", mapperStart);
const mapperFnStart = offersSource.indexOf("function promoFailureMessage", mapperStart);
const mapperFnEnd = offersSource.indexOf("function OffersPage", mapperFnStart);
if (mapperStart < 0 || constsEnd < 0 || mapperFnStart < 0 || mapperFnEnd < 0) {
  throw new Error("Could not locate the /offers promo failure mapper");
}
// The route now also exports a JSX empty-state component between the constants
// and the mapper; slice only the plain-TS pieces so `new Function` stays valid.
const mapperSource = (
  offersSource.slice(mapperStart, constsEnd) +
  "\n" +
  offersSource.slice(mapperFnStart, mapperFnEnd)
).replace(/\bexport\s+(?=(?:const|function|type|interface)\b)/g, "");
const compiled = transformSync(mapperSource, { loader: "ts" });

const promoFailureMessage = new Function(
  "toUserMessage",
  "console",
  `${compiled.code}\nreturn promoFailureMessage;`,
)(toUserMessage, { error: vi.fn() }) as (res: {
  success: false;
  error: { code: string; message: string };
}) => string;

const BACKEND_RETRY_COPY = "We couldn't check this coupon just now — please try again in a moment.";

describe("/offers promo failure copy", () => {
  it("shows the authority's retry copy for COUPON_USAGE_UNAVAILABLE", () => {
    const actual = promoFailureMessage({
      success: false,
      error: { code: "COUPON_USAGE_UNAVAILABLE", message: BACKEND_RETRY_COPY },
    });
    expect(actual).toBe(BACKEND_RETRY_COPY);
    expect(actual).not.toBe(GENERIC_ERROR_MESSAGE);
  });

  it("still maps an uncatalogued code to generic copy", () => {
    const actual = promoFailureMessage({
      success: false,
      error: { code: "COUPON_CHECK_UNAVAILABLE", message: "fetch failed" },
    });
    expect(actual).toBe(GENERIC_ERROR_MESSAGE);
  });
});
