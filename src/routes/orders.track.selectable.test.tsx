/**
 * The tracking page must stay text-selectable so customers can copy the
 * order number, delivery address and receipt amounts. A page-wide
 * `select-none` wrapper blocks that selection.
 *
 * @vitest-environment jsdom
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const source = readFileSync(
  join(process.cwd(), "src/routes/orders.$orderId.track.tsx"),
  "utf8",
);

describe("order tracking page text selection", () => {
  it("does not apply select-none anywhere on the tracking page", () => {
    expect(source).not.toContain("select-none");
  });

  it("keeps the order number, address and receipt copy present to select", () => {
    expect(source).toContain("Order #${shortOrderNum}");
    expect(source).toContain("customerAddressText={addressText}");
    expect(source).toContain('data-testid="receipt-total-amount"');
  });
});
