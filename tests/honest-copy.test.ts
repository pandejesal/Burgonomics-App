import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * I7 (session 20261129, cross-cutting verification, Medium): the UI promised
 * things the system does not do.
 *
 *  - Cancel copy said "instant refund"; the backend parks online refunds for
 *    review (`autoRefund` / refund claim lane), so the money is not instant.
 *  - The legal payment section offered doorstep cash for delivery, while
 *    delivery is prepaid through Razorpay and cash is a counter-only lane for
 *    takeaway and dine-in.
 *  - The checkout consent box said "We'll message this order's status to the
 *    phone number on your account", but no WhatsApp sender exists.
 *
 * This pins the corrected claims at the source level: prose has no runtime
 * assertion, so a grep is the honest regression test.
 */
const src = (rel: string) => readFileSync(resolve(process.cwd(), "src", rel), "utf8");

describe("customer copy does not overstate what the system does (I7)", () => {
  it("never promises an instant refund", () => {
    for (const rel of [
      "features/tracking/components/OrderCancellationGrace.tsx",
      "features/legal/content/legalContent.ts",
    ]) {
      expect(src(rel).toLowerCase(), `${rel} must not promise an instant refund`).not.toContain(
        "instant refund",
      );
    }
  });

  it("describes prepaid delivery and counter-only cash, with no doorstep cash lane", () => {
    const legal = src("features/legal/content/legalContent.ts");
    expect(legal).toContain("Delivery: prepaid only");
    expect(legal).toContain("nothing is collected by the rider");
    expect(legal).toContain("takeaway and dine-in orders may be paid in cash at the counter");
    expect(legal).not.toMatch(/cash[ -]on[ -]delivery|\bCOD\b/i);
  });

  it("does not promise a WhatsApp message that no sender can deliver", () => {
    const checkbox = src("features/checkout/components/WhatsappOptInCheckbox.tsx");
    expect(checkbox).toContain("Saves your consent for WhatsApp order updates");
    expect(checkbox).not.toContain("We&apos;ll message this order");
  });
});
