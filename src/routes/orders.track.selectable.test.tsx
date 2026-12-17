/**
 * These customer-facing pages must stay text-selectable so customers can copy
 * order numbers, addresses, email addresses and receipt amounts. A page-wide
 * `select-none` wrapper blocks that selection; only controls (buttons/chips)
 * may opt out, never the page container.
 *
 * @vitest-environment jsdom
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const PAGES = [
  "src/routes/orders.$orderId.track.tsx",
  "src/routes/orders.index.tsx",
  "src/routes/support.tsx",
] as const;

const sourceOf = (page: string) => readFileSync(join(process.cwd(), page), "utf8");

/** True when a page container class string carries `select-none`. */
function hasPageWideSelectNone(source: string): boolean {
  return /className="[^"]*mx-auto[^"]*select-none[^"]*"[^>]*>/.test(source);
}

describe("order and support pages keep text selectable", () => {
  for (const page of PAGES) {
    it(`${page} does not apply select-none to the page wrapper`, () => {
      const source = sourceOf(page);
      expect(hasPageWideSelectNone(source), `${page} wrapper must stay selectable`).toBe(false);
      // The tracking page is the precedent: no select-none at all there.
      if (page.endsWith("orders.$orderId.track.tsx")) {
        expect(source).not.toContain("select-none");
      }
    });
  }

  it("keeps the order number, address and receipt copy present to select", () => {
    const tracking = sourceOf("src/routes/orders.$orderId.track.tsx");
    expect(tracking).toContain("Order #${shortOrderNum}");
    expect(tracking).toContain("customerAddressText={addressText}");
    expect(tracking).toContain('data-testid="receipt-total-amount"');

    // The order history and support pages expose copyable identifiers/contacts.
    expect(sourceOf("src/routes/orders.index.tsx")).toContain("OrderHistoryCard");
    expect(sourceOf("src/routes/support.tsx")).toContain("mailto:");
  });
});
