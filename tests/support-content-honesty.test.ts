import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { LOCAL_FAQS } from "../src/features/support/data/faqs";
import { LOCAL_CHANNELS } from "../src/features/support/data/channels";
import { LOCAL_ISSUE_CATEGORIES } from "../src/features/support/data/issueCategories";
import { APP } from "../src/core/constants/app";
import {
  CGST_RATE_PERCENT,
  GST_RATE_PERCENT,
  SGST_RATE_PERCENT,
} from "../src/shared/pricing/gstDisclosure";

/**
 * The Help screen is opened by every App Store reviewer, so its content must be
 * true. These tests are the guard against invented facts: every FAQ answer must
 * restate something the app actually says, and every contact detail must come
 * from real app config.
 *
 * The sources are the app's own pages/flows:
 *   legal content — pricing/GST, fee breakup, delivery fee, cancellation, refund
 *   (rendered by src/routes/{terms,refund-policy,privacy}.tsx)
 *   privacy content — account deletion, retention, Razorpay handling
 *   orders track — live status
 *   support UI   — ticket creation, photo attach
 *   APP          — contact addresses, veg promise
 *
 * The legal copy moved out of the route files into
 * `src/features/legal/content/legalContent.ts` so the in-app pages and the
 * public store-listing URLs render the same text. The assertions below are the
 * same statements as before, read from that single source.
 */

const read = (p: string) => readFileSync(resolve(__dirname, p), "utf8");
const termsSrc = read("../src/features/legal/content/legalContent.ts");
const privacySrc = termsSrc;
const refundSrc = termsSrc;

const byId = (id: string) => {
  const faq = LOCAL_FAQS.find((f) => f.id === id);
  if (!faq) throw new Error(`FAQ ${id} missing`);
  return faq;
};

describe("FAQ answers are grounded in the app's own statements", () => {
  it("GST/pricing answer matches what the terms section states", () => {
    // Source text must interpolate the shared rates (never retype them) and
    // really say they are added at checkout.
    expect(termsSrc).toContain("GST at ${GST_RATE_PERCENT}%");
    expect(termsSrc).toContain("CGST ${CGST_RATE_PERCENT}% + SGST ${SGST_RATE_PERCENT}%");
    expect(termsSrc).toContain("added at checkout");
    expect(termsSrc).not.toContain("never added on top");
    const a = byId("faq-pricing-gst").answer;
    expect(a).toContain("exclude GST");
    expect(a).toContain(`GST at ${GST_RATE_PERCENT}%`);
    expect(a).toContain(`CGST ${CGST_RATE_PERCENT}%`);
    expect(a).toContain("added at checkout");
    expect(a).toContain("packaging");
  });

  it("fee-breakup answer matches the checkout formula in the legal content", () => {
    // src/features/cart/components/BillBreakdown.tsx computes
    // subtotal - coupon + packaging + delivery. The old copy promised an
    // optional rider tip, but tipping is pinned to 0 in the payment transport,
    // so the copy must not offer a line the checkout cannot charge.
    expect(termsSrc).not.toContain("Item Total + Packaging + Delivery Fee");
    expect(termsSrc).toContain("less any coupon discount");
    expect(byId("faq-charges-breakup").answer).toContain("less any coupon discount");
    expect(byId("faq-charges-breakup").answer).not.toMatch(/rider tip/i);
  });

  it("delivery-fee answer says it is a live courier quote, as terms states", () => {
    expect(termsSrc).toMatch(/delivery fee is a live price/);
    const a = byId("faq-delivery-fee").answer;
    expect(a).toMatch(/live price|live quote/i);
    expect(a).toMatch(/before you pay/i);
  });

  it("refund answer restates the 5-7 business day promise and nothing tighter", () => {
    // terms.tsx writes "within 5–7 business days via Razorpay"; match the
    // stable core so an en/em-dash difference cannot make this vacuous.
    expect(termsSrc).toMatch(/5.7 business\s+days/);
    const a = byId("faq-refund").answer;
    expect(a).toMatch(/5.7 business days/);
    expect(a).toContain("Razorpay");
  });

  it("cancellation answer restates the legal stage-and-rider self-serve window", () => {
    // Owner policy 2026-11-18: the legal content (and the track screen it
    // describes) allows self-serve cancellation while being prepared or earlier
    // and before a rider is assigned — no 60-second timer. FAQ must not promise
    // more than that (and must keep naming Help & Support / store contact once
    // the window closes).
    expect(refundSrc).toMatch(/before a rider has been assigned/);
    expect(refundSrc).toMatch(/being prepared or earlier/i);
    expect(refundSrc).not.toContain("CUSTOMER_SELF_SERVE_CANCEL_WINDOW_SECONDS");
    const a = byId("faq-cancel").answer;
    expect(a).not.toMatch(/60[- ]second/i);
    expect(a).toMatch(/being prepared or earlier/i);
    expect(a).toMatch(/support ticket/i);
    expect(a).toMatch(/rider has been assigned/i);
    expect(a).not.toMatch(/kitchen confirms/i);
    // W7-R1-F2: the Order Details screen offers Cancel order on an UNPAID order
    // while unpaid (paymentState === "unpaid"), so the Help answer and the legal
    // copy must state that route explicitly.
    expect(a).toMatch(/Order Details/i);
    expect(a).toMatch(/unpaid/i);
    expect(a).toMatch(/no refund|nothing was charged/i);
  });

  it("account-deletion answer matches privacy.tsx paths and retention", () => {
    expect(privacySrc).toMatch(/Profile . Settings . Delete Account/);
    expect(privacySrc).toContain("8 years");
    const a = byId("faq-delete-account").answer;
    expect(a).toContain("Profile → Settings → Delete Account");
    expect(a).toContain("8 years");
    // F6: no DPO exists and no dedicated privacy mailbox is printed; deletion
    // requests route to the monitored support mailbox.
    expect(a).toContain(APP.grievanceEmail);
    expect(a).not.toMatch(/data protection officer/i);
  });

  it("customer-facing support copy never names a Data Protection Officer", () => {
    // Owner decision 2026-12-16: no DPO is appointed and the temporary contact
    // is support@burgonomics.com. Any "Data Protection Officer" phrasing would
    // point a reviewer at a role that does not exist.
    const customerFacing = [
      ...LOCAL_FAQS.map((f) => `${f.question} ${f.answer}`),
      ...LOCAL_CHANNELS.map((c) => `${c.label} ${c.helper ?? ""}`),
    ];
    for (const text of customerFacing) {
      expect(text).not.toMatch(/data protection officer/i);
    }
  });

  it("payment-handling answer matches privacy.tsx's Razorpay statement", () => {
    expect(privacySrc).toMatch(/handled directly by Razorpay/);
    const a = byId("faq-payment-methods").answer;
    expect(a).toContain("Razorpay");
    expect(a).toMatch(/does not store/i);
  });

  it("the photo-attach answer matches the client's real limits (3 files, 5 MB)", () => {
    const formSrc = read("../src/features/support/components/CreateTicketForm.tsx");
    expect(formSrc).toContain("5 * 1024 * 1024");
    const a = byId("faq-photos").answer;
    expect(a).toContain("3 photos");
    expect(a).toContain("5 MB");
  });

  it("the veg answer matches the terms' vegetarian disclosure", () => {
    expect(termsSrc).toContain("Vegetarian items");
    const a = byId("faq-veg").answer;
    expect(a).toMatch(/vegetarian/i);
    // The menu is 100% Pure Veg: a veg/non-veg label claim contradicts it.
    expect(a).not.toMatch(/non-veg/i);
    expect(a).toMatch(/100% Pure Veg/i);
    expect(a).toMatch(/green veg mark/i);
    expect(APP.vegPromise).toBe("100% Pure Veg");
  });

  it("the delivery-time answer states the outlet estimate is not a promise", () => {
    // StoreCard publishes etaMinutes from the outlet config, so the help
    // centre may not claim that no delivery timeline exists anywhere.
    const storeCard = read("../src/features/stores/components/StoreCard.tsx");
    expect(storeCard).toMatch(/etaMinutes/);
    const a = byId("faq-delivery-time").answer;
    expect(a).toMatch(/estimate/i);
    expect(a).toMatch(/not a guaranteed promise/i);
    expect(a).toMatch(/outlet/i);
    // Still no invented numeric window.
    expect(a).not.toMatch(/\b\d+\s*(?:-|–|to)?\s*\d*\s*(?:minutes?|mins?|hours?)\b/i);
  });
});

describe("support UI promises no unquantified service level", () => {
  const formSrc = read("../src/features/support/components/CreateTicketForm.tsx");

  it("never promises rapid or fast resolution", () => {
    // W9-R1-F9: the form header read "Submit details for rapid resolution with
    // our branch manager" — a speed promise nothing in the app measures or
    // guarantees. A ticket is routed to the store's team; that is all that is
    // known.
    expect(formSrc).not.toMatch(/rapid(?:ly)? resolution/i);
    expect(formSrc).not.toMatch(/fast(?:er)? (?:response|resolution|reply|turnaround)/i);
    expect(formSrc).not.toMatch(/quick(?:ly)? resolution/i);
  });

  it("states the routing the server really performs", () => {
    expect(formSrc).toMatch(/route this ticket/i);
    expect(formSrc).toMatch(/Your Tickets/);
  });
});

describe("FAQs invent no unsupported facts", () => {
  it("contains no invented delivery timeline or promised minutes", () => {
    for (const f of LOCAL_FAQS) {
      // No "30 minutes" style delivery promise, and no numeric ETA.
      expect(f.answer, `${f.id} must not promise a delivery time`).not.toMatch(
        /\b\d+\s*(?:-|–|to)?\s*\d*\s*(?:minutes?|mins?|hours?)\b.*(?:deliver|arrive)/i,
      );
    }
  });

  it("contains no invented delivery areas or pin codes", () => {
    for (const f of LOCAL_FAQS) {
      expect(f.answer, `${f.id} must not invent areas`).not.toMatch(
        /\b(?:Ahmedabad|Gujarat|Satellite|380015)\b/,
      );
      expect(f.answer).not.toMatch(/\b\d{6}\b/); // pin code
    }
  });

  it("contains no invented price, discount or free-delivery offer", () => {
    for (const f of LOCAL_FAQS) {
      expect(f.answer).not.toMatch(/free delivery/i);
      expect(f.answer).not.toMatch(/₹\s?\d+/);
      expect(f.answer).not.toMatch(/\b\d+%\s*off\b/i);
    }
  });

  it("contains no phone number, WhatsApp or support hours", () => {
    for (const f of LOCAL_FAQS) {
      expect(f.answer).not.toMatch(/\+?\d[\d\s-]{8,}/); // phone-like
      expect(f.answer).not.toMatch(/whatsapp/i);
      expect(f.answer).not.toMatch(/\b(?:mon|tue|wed|thu|fri|sat|sun)\b.*\b\d{1,2}\s*(?:am|pm)/i);
    }
  });
});

describe("channels expose only real configured contact details", () => {
  it("uses APP.supportEmail / APP.grievanceEmail verbatim, never a new address", () => {
    const emailValues = LOCAL_CHANNELS.filter((c) => c.kind === "email").map((c) => c.value);
    expect(emailValues.length).toBeGreaterThan(0);
    for (const v of emailValues) {
      expect([APP.supportEmail, APP.grievanceEmail]).toContain(v);
    }
  });

  it("exposes only the verified deck WhatsApp line, never an invented number", () => {
    const whatsapp = LOCAL_CHANNELS.filter((c) => c.kind === "whatsapp");
    expect(whatsapp.length).toBe(1);
    expect(whatsapp[0].value).toBe(APP.supportWhatsApp);
    // F11: the number is the franchise-deck line, not order support. Without
    // owner confirmation it must be labelled honestly and never as WhatsApp
    // help for orders.
    expect(whatsapp[0].label).toBe("Franchise enquiries");
    expect(whatsapp[0].label).not.toMatch(/support/i);
    expect(whatsapp[0].helper).toMatch(/not order support/i);
    expect(LOCAL_CHANNELS.some((c) => c.kind === "call")).toBe(false);
    expect(LOCAL_CHANNELS.some((c) => c.kind === "chat")).toBe(false);
  });

  it("always offers in-app ticketing, which really works", () => {
    const ticket = LOCAL_CHANNELS.find((c) => c.id === "in-app-ticket");
    expect(ticket).toBeDefined();
    expect(ticket?.available).toBe(true);
    expect(ticket?.kind).toBe("form");
  });

  it("APP has only the verified support WhatsApp key, no invented phone or hours", () => {
    const keys = Object.keys(APP);
    expect(keys).toContain("supportWhatsApp");
    expect(keys.some((k) => /phone|hours/i.test(k))).toBe(false);
  });
});

describe("categories come from the app's single vocabulary", () => {
  it("lists exactly the six TicketCategory codes", () => {
    expect(LOCAL_ISSUE_CATEGORIES.map((c) => c.id)).toEqual([
      "LATE_DELIVERY",
      "MISSING_ITEM",
      "FOOD_QUALITY",
      "WRONG_ORDER",
      "PAYMENT_ISSUE",
      "OTHER",
    ]);
  });

  it("agrees with the labels CreateTicketForm already renders", () => {
    const formSrc = read("../src/features/support/components/CreateTicketForm.tsx");
    for (const c of LOCAL_ISSUE_CATEGORIES) {
      // The code must exist in the form's own CATEGORIES table.
      expect(formSrc).toContain(`"${c.id}"`);
    }
  });
});
