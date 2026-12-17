/**
 * The checkout modal's brand image must resolve to a file that ships.
 *
 * `buildCheckoutOptions()` used to point `image` at `/brand/burgonomics-logo.png`,
 * but `public/` has no `brand/` directory — only `public/burgonomics-logo.png`.
 * Razorpay silently drops an unreachable image, so the defect was invisible in
 * the modal (the brand mark just fell back to the gateway placeholder).
 *
 * @vitest-environment jsdom
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { buildCheckoutOptions } from "./razorpayAdapter";

// Vitest runs with the app directory as cwd; `import.meta.url` is not a file:
// URL under the jsdom environment, so it cannot be turned into a path.
const PUBLIC_DIR = resolve(process.cwd(), "public");

const testOrder = {
  orderId: "order_ABCDEFGHIJKLMN",
  razorpayOrderId: "order_ABCDEFGHIJKLMN",
  keyId: "rzp_test_unit",
  amount: 115,
  amountPaise: 11500,
  currency: "INR",
  receipt: "rcpt_1",
} as never;

describe("checkout brand image", () => {
  it("resolves to a file that exists in public/", () => {
    const image = buildCheckoutOptions({ order: testOrder }).image;

    expect(typeof image).toBe("string");
    const relative = String(image).replace(/^\//, "");
    expect(relative).not.toBe("");
    expect(existsSync(resolve(PUBLIC_DIR, relative)), `public/${relative} must exist`).toBe(true);
  });

  it("uses the shipped logo path, not the absent /brand/ directory", () => {
    const image = buildCheckoutOptions({ order: testOrder }).image;

    expect(image).toBe("/burgonomics-logo.png");
    expect(String(image)).not.toContain("/brand/");
  });
});
