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
    for (const rel of ["features/legal/content/legalContent.ts"]) {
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

  // W9-R1-F3: three modules still described a planned replace-the-mock /
  // "tomorrow it will sync to Petpooja" world, and the routes README still
  // claimed TanStack Start even though the app is a static TanStack Router SPA.
  // A stale plan is a false statement about the shipped system, so it is
  // pinned here alongside the customer-facing copy.
  it("documents the live architecture, not a planned placeholder", () => {
    const menuRepo = src("features/menu/repositories/MenuRepository.ts");
    expect(menuRepo).not.toMatch(/Swapping the mock service/i);
    expect(menuRepo).toContain("menuService");
    expect(menuRepo).toContain("`products` collection");

    const cartRepo = src("features/cart/repositories/CartRepository.ts");
    expect(cartRepo).not.toMatch(/sync mutations to PETPOOJA/i);
    expect(cartRepo).not.toMatch(/POST\s+\/v1\/cart/);
    // The real authority chain: device store + pricing engine, server coupon
    // quote, server-owned order push.
    expect(cartRepo).toContain("pricingEngine");
    expect(cartRepo).toContain("coupons/quote");

    const offers = src("routes/offers.tsx");
    expect(offers).not.toMatch(/will call PETPOOJA/i);
    expect(offers).toContain("OfferRepository");

    const routesReadme = src("routes/README.md");
    expect(routesReadme).not.toMatch(/TanStack Start/);
    expect(routesReadme).toContain("TanStack **Router**");
    expect(routesReadme).toContain("static SPA");
    expect(routesReadme).toContain("routeTree.gen.ts");
  });
});
