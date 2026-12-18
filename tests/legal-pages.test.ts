import { describe, expect, it } from "vitest";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  CUSTOMER_SELF_SERVE_CANCEL_WINDOW_SECONDS,
  LEGAL_DOCUMENTS,
  LEGAL_DOCUMENTS_BY_SLUG,
  LEGAL_FACTS_TO_CONFIRM,
  LEGAL_PLACEHOLDERS,
  PLACEHOLDER_TOKEN,
  legalPublicPath,
  legalRoutePath,
} from "../src/features/legal/content/legalContent";
import { renderedText, renderLegalDocument } from "../src/features/legal/renderLegal";
import { renderLegalFactsMarkdown } from "../src/features/legal/factsMarkdown";
import { PLACEHOLDER_LABELS } from "../src/features/legal/placeholders";
import {
  CGST_RATE_PERCENT,
  GST_RATE_PERCENT,
  SGST_RATE_PERCENT,
} from "../src/shared/pricing/gstDisclosure";

/**
 * LEGAL PAGES — the four documents a store reviewer opens, plus the stable
 * public URLs generated for the store listing.
 *
 * The rules pinned here:
 *   1. the four documents exist, in the app and at a public path;
 *   2. every placeholder token has a declared fact, and every declared fact
 *      is used — so the published LEGAL-FACTS-NEEDED list cannot drift;
 *   3. a missing statutory fact is visibly MARKED, never a plausible-looking
 *      number or a bare role title (that was the original defect: the Grievance
 *      Officer rendered as "Manager — Legal" and the FSSAI line vanished);
 *   4. the cancellation copy matches exactly what the app offers (the 60-second
 *      self-serve button) and never promises more than the server accepts;
 *   5. retention separates our own 8-year policy from the GST statutory floor
 *      (at least 6 years from the annual-return due date);
 *   6. the published HTML carries the same text as the app, has no BOM, and
 *      does not resurrect the old entity names.
 */

const read = (relativePath: string) => readFileSync(resolve(__dirname, relativePath), "utf8");

describe("1. four documents, one per legal surface", () => {
  it("declares privacy, terms, refund/cancellation and grievance", () => {
    expect(LEGAL_DOCUMENTS.map((document) => document.slug)).toEqual([
      "privacy",
      "terms",
      "refund-policy",
      "grievance",
    ]);
  });

  it("maps each slug to a document and a stable path pair", () => {
    for (const slug of ["privacy", "terms", "refund-policy", "grievance"] as const) {
      expect(LEGAL_DOCUMENTS_BY_SLUG[slug].slug).toBe(slug);
      expect(legalRoutePath(slug)).toBe(`/${slug}`);
      expect(legalPublicPath(slug)).toBe(`/legal/${slug}`);
    }
  });

  it("every document has at least three sections of real copy", () => {
    for (const document of LEGAL_DOCUMENTS) {
      expect(document.sections.length, `${document.slug} sections`).toBeGreaterThanOrEqual(3);
      expect(document.summary.trim().length).toBeGreaterThan(40);
    }
  });
});

describe("2. placeholders are declared, used, and visibly marked", () => {
  const rendered = LEGAL_DOCUMENTS.map((document) =>
    renderLegalDocument(document, PLACEHOLDER_LABELS),
  );
  const used = new Set(rendered.flatMap((document) => document.placeholderIds));

  it("every token in the copy maps to a declared placeholder fact", () => {
    const declaredIds = LEGAL_PLACEHOLDERS.map((placeholder) => placeholder.id);
    for (const id of used) expect(declaredIds, `undeclared token ${id}`).toContain(id);
  });

  it("every declared placeholder fact is used by at least one document", () => {
    // A fact nobody prints is dead weight in LEGAL-FACTS-NEEDED.md and lets the
    // list look complete while a page still has an unmarked gap.
    const unused = LEGAL_PLACEHOLDERS.map((placeholder) => placeholder.id).filter(
      (id) => !used.has(id),
    );
    expect(unused, "declared but unused placeholder ids").toEqual([]);
  });

  it("renders every gap as a marked value, never as invented copy", () => {
    for (const document of rendered) {
      const text = renderedText(document);
      // Any token left in text means a label map missed an id.
      expect(text, `${document.slug} unresolved token`).not.toMatch(PLACEHOLDER_TOKEN);
      for (const mark of text.match(/\[TO BE SUPPLIED: [^\]]*\]/g) ?? []) {
        expect(mark).not.toBe("[TO BE SUPPLIED: ]");
      }
    }
  });

  it("the privacy and grievance pages carry the monitored support mailbox, not an officer placeholder", () => {
    // Owner decisions 2026-12-10 (no separate named Grievance Officer) and
    // 2026-12-16 (privacy/grievance/nodal requests route to support@ while
    // dedicated mailboxes do not exist). Neither page may print a marked gap,
    // an uncreated dedicated address, or the old "Manager — Legal" stand-in.
    const privacy = renderedText(rendered[0]);
    const grievance = renderedText(rendered[3]);
    for (const text of [privacy, grievance]) {
      expect(text).toContain("support@burgonomics.com");
      expect(text).not.toContain("privacy@burgonomics.com");
      expect(text).not.toContain("nodal@burgonomics.com");
      expect(text).not.toContain("[TO BE SUPPLIED:");
      expect(text).not.toContain("Grievance Officer");
      expect(text).not.toContain("Manager — Legal");
      expect(text).not.toContain("Manager - Legal");
      // No DPO is appointed; the monitored mailbox is labelled as a contact,
      // never as an officer title.
      expect(text).not.toContain("Data Protection Officer");
    }
  });

  it("never prints a masked (X-filled) registration id as if it were real", () => {
    for (const document of rendered) {
      const text = renderedText(document);
      expect(text).not.toMatch(/1072X{4,}/);
      expect(text).not.toMatch(/24X{4,}/);
    }
  });

  it("names the remaining facts the owner must confirm even though a value prints", () => {
    expect(LEGAL_FACTS_TO_CONFIRM.map((fact) => fact.id)).toEqual([
      "grievance-mailbox",
      "fssai-per-outlet",
    ]);
    // Owner decision 2026-12-16: the temporary support mailbox is an
    // operational monitoring note; the per-outlet FSSAI licence is the only
    // release-blocking fact.
    expect(
      LEGAL_FACTS_TO_CONFIRM.filter((fact) => fact.blocking !== false).map((fact) => fact.id),
    ).toEqual(["fssai-per-outlet"]);
  });
});

describe("3. the cancellation copy matches the app and the server", () => {
  const refund = renderedText(
    renderLegalDocument(LEGAL_DOCUMENTS_BY_SLUG["refund-policy"], PLACEHOLDER_LABELS),
  );
  const terms = renderedText(
    renderLegalDocument(LEGAL_DOCUMENTS_BY_SLUG.terms, PLACEHOLDER_LABELS),
  );

  // The order screen that gives the customer the Cancel button. Read as source
  // so a change to the implemented window fails here instead of silently making
  // the published copy wrong.
  const trackRoute = read("../src/routes/orders.$orderId.track.tsx");
  // The Order Details screen, which keeps a Cancel order action on an UNPAID
  // order (W7-R1-F2). The legal copy names that route, so it is pinned here too.
  const detailRoute = read("../src/routes/orders.$orderId.index.tsx");
  // The server that decides a customer cancellation. It lives in the sibling
  // `functions/` package; when this repo is checked out alone the copy
  // assertions below still run and the constants pin is skipped.
  const cancelServerPath = resolve(
    __dirname,
    "../../functions/src/modules/orders/customerCancel.ts",
  );
  const cancelServer = existsSync(cancelServerPath) ? readFileSync(cancelServerPath, "utf8") : "";

  it("advertises exactly the 60-second window the order screen implements", () => {
    // W9-R1-F6: the screen must DERIVE the window from the shared constant.
    // The old bare `60` (countdown, aria-valuemax and progress width) could
    // drift from the legal copy without any test noticing a divergence.
    const routeWindow = trackRoute.match(/Math\.max\(0,\s*([A-Z][A-Z0-9_]*)\s*-\s*elapsed\)/);
    expect(routeWindow, "order screen countdown constant").not.toBeNull();
    expect(routeWindow?.[1]).toBe("CUSTOMER_SELF_SERVE_CANCEL_WINDOW_SECONDS");
    expect(trackRoute).toContain(
      'import { CUSTOMER_SELF_SERVE_CANCEL_WINDOW_SECONDS } from "@/features/legal/content/legalContent"',
    );
    expect(trackRoute, "no bare 60-second countdown literal").not.toMatch(/Math\.max\(0,\s*60\s*-/);
    expect(trackRoute, "aria-valuemax must use the constant").not.toMatch(/aria-valuemax=\{60\}/);
    expect(trackRoute, "progress width must use the constant").not.toMatch(
      /remainingSec\s*\/\s*60\b/,
    );
    expect(refund).toContain(`${CUSTOMER_SELF_SERVE_CANCEL_WINDOW_SECONDS} seconds`);
    expect(terms).toContain(`${CUSTOMER_SELF_SERVE_CANCEL_WINDOW_SECONDS} seconds`);
  });

  it("names only the statuses the order screen keeps cancellable", () => {
    // Same status set the route uses to show the Cancel button. Parsed rather
    // than string-matched so a reformat does not fail the pin, while adding or
    // removing a status still does.
    const cancelSet = trackRoute.match(/CANCELLABLE_STATUS_CODES\s*=\s*new Set\(\[([^\]]*)\]\)/);
    expect(cancelSet, "CANCELLABLE_STATUS_CODES declaration").not.toBeNull();
    const cancellableStatuses = [...(cancelSet?.[1] ?? "").matchAll(/"([A-Z_]+)"/g)].map(
      (match) => match[1],
    );
    expect(cancellableStatuses).toEqual(["PLACED", "ORDER_PLACED", "PENDING", "CONFIRMED"]);
    expect(refund).toMatch(/placed, pending or confirmed/i);
    // The old copy promised cancellation "while your order is being prepared or
    // earlier". The app's button closes after 60 seconds, so that promise is
    // withdrawn rather than left standing over a button the customer never sees.
    expect(refund).not.toMatch(/being prepared or earlier/i);
    expect(terms).not.toMatch(/being prepared or earlier/i);
    expect(refund).not.toMatch(/cancel any time/i);
    expect(refund).not.toMatch(/any time before delivery/i);
    expect(terms).not.toMatch(/cancel any time/i);
  });

  it("keeps the server's own refusals honest", () => {
    if (cancelServer) {
      const riderLegs = cancelServer.match(/RIDER_ASSIGNED_LEGS\s*=\s*\[([^\]]*)\]/);
      expect(riderLegs, "RIDER_ASSIGNED_LEGS declaration").not.toBeNull();
      expect([...(riderLegs?.[1] ?? "").matchAll(/"([a-z_]+)"/g)].map((m) => m[1])).toEqual([
        "driver_allocated",
        "rider_assigned",
        "in_transit",
      ]);
      expect(cancelServer).toMatch(/CUSTOMER_CANCEL_MAX_RANK\s*=\s*2\b/);
    }
    expect(refund).toMatch(/before a rider has been assigned/i);
    expect(refund).toMatch(/ready, picked up or out for delivery/i);
    expect(refund).toMatch(/refuses the cancellation/i);
    expect(refund).toMatch(/re-checks ownership/i);
    expect(refund).toMatch(/on the server, not only on your phone/i);
  });

  it("states the unpaid-order cancel route honestly", () => {
    // W7-R1-F2: Order Details offers Cancel order on an unpaid order for as
    // long as it stays unpaid, which the 60-second window alone contradicted.
    // The copy must name that screen, say no money moved and no refund is due,
    // and never promise an unbounded window on a PAID order.
    expect(detailRoute).toMatch(/paymentState === "unpaid"/);
    expect(detailRoute).toMatch(/handleCancelUnpaid/);
    for (const text of [refund, terms]) {
      expect(text).toMatch(/Order Details/i);
      expect(text).toMatch(/unpaid/i);
      expect(text).toMatch(/no refund|nothing was charged/i);
    }
    expect(refund).toMatch(/past preparation|moved it past preparation/i);
    expect(refund).not.toMatch(/cancel any time/i);
    expect(terms).not.toMatch(/cancel any time/i);
  });

  it("states the human refund-approval step and the Razorpay route", () => {
    expect(refund).toMatch(/Razorpay/);
    expect(refund).toMatch(/5–7 business days|5-7 business days/);
    expect(refund).toMatch(/human check/);
  });

  it("covers the two launch payment routes", () => {
    expect(refund).toMatch(/prepaid delivery orders/i);
    expect(refund).toMatch(/Counter cash/);
    expect(refund).toMatch(/original payment method/);
    expect(refund).not.toMatch(/cash[ -]on[ -]delivery|\bCOD\b/i);
  });

  it("states that counter cash taken before preparation has nothing to refund", () => {
    expect(refund).toMatch(/cancelled before payment at the counter has taken no money/);
    expect(refund).toMatch(/outlet refunds it at the counter/);
  });
});

describe("3b. the bill the terms promise is the bill the cart computes", () => {
  const terms = renderedText(
    renderLegalDocument(LEGAL_DOCUMENTS_BY_SLUG.terms, PLACEHOLDER_LABELS),
  );

  it("names the coupon line and never promises a tip the app does not charge", () => {
    // src/features/cart/utils/cartBill.ts (cartBillView) computes the single
    // bill equation: subtotal - coupon + packaging + delivery. Tipping is
    // pinned to 0 in the payment transport (owner decision 2026-11-25 #1), so
    // the terms must not advertise an optional rider tip the checkout cannot
    // charge.
    expect(terms).toMatch(/coupon discount/i);
    expect(terms).not.toMatch(/rider tip/i);
    expect(terms).not.toMatch(/Item Total \+ Packaging \+ Delivery Fee/i);
  });

  it("states menu prices exclude GST, which is added at checkout", () => {
    expect(terms).toMatch(/exclude GST/i);
    expect(terms).toMatch(/added at checkout/i);
    // W8-R1-F5: the rate is interpolated from the shared pricing constants, so
    // the page renders the live values rather than a retyped "5% / 2.5%".
    expect(terms).toContain(`GST at ${GST_RATE_PERCENT}%`);
    expect(terms).toContain(`CGST ${CGST_RATE_PERCENT}% + SGST ${SGST_RATE_PERCENT}%`);
  });
});

describe("3c. retention separates our policy from the GST statutory floor", () => {
  const privacy = renderedText(
    renderLegalDocument(LEGAL_DOCUMENTS_BY_SLUG.privacy, PLACEHOLDER_LABELS),
  );
  const grievance = renderedText(
    renderLegalDocument(LEGAL_DOCUMENTS_BY_SLUG.grievance, PLACEHOLDER_LABELS),
  );

  it("states 8 years as our retention policy, never as a GST requirement", () => {
    for (const text of [privacy, grievance]) {
      expect(text).toMatch(/8 years/i);
      expect(text).toMatch(/our own retention policy|retention policy/i);
      // CGST Act s.36: 72 months (6 years) from the annual-return due date.
      expect(text).toMatch(/at least 6 years|6 years \(72 months\)/i);
    }
    // The retired claim: "Order invoices: 8 years (GST law)".
    expect(privacy).not.toMatch(/8 years \(GST law\)/i);
    expect(privacy).not.toMatch(/GST invoices are kept for 8 years/i);
  });

  it("no legal file ties GST law to an 8-year requirement", () => {
    // Sentence-level scan: a sentence may mention GST and 8 years together only
    // when it also states the statutory 6-year/72-month floor.
    const files = [
      ...filesUnder(resolve(__dirname, "../src/features/legal")),
      ...filesUnder(resolve(__dirname, "../public/legal")),
      resolve(__dirname, "../scripts/render-legal-html.ts"),
    ];
    expect(files.length, "legal files scanned").toBeGreaterThan(5);
    const offenders = files.flatMap((file) => {
      // Strip markup first: a list item ends `.</li>`, so raw HTML would glue
      // several unrelated sentences (and their GST/8-year words) together.
      const text = readFileSync(file, "utf8").replace(/<[^>]+>/g, " ");
      return text
        .split(/(?<=[.!?])\s+/)
        .filter(
          (sentence) =>
            /GST/i.test(sentence) &&
            /8 years/i.test(sentence) &&
            !/6 years|72 months/i.test(sentence),
        )
        .map((sentence) => `${file}: ${sentence.trim().slice(0, 160)}`);
    });
    expect(offenders, "GST law must not be said to require 8 years").toEqual([]);
  });
});

describe("4. the public HTML is generated and matches the app", () => {
  const privacyHtml = read("../public/legal/privacy/index.html");
  const refundHtml = read("../public/legal/refund-policy/index.html");
  const grievanceHtml = read("../public/legal/grievance/index.html");
  const indexPath = read("../public/legal/index.html");

  it("ships a page for every document plus an index", () => {
    for (const path of [
      "../public/legal/privacy/index.html",
      "../public/legal/terms/index.html",
      "../public/legal/refund-policy/index.html",
      "../public/legal/grievance/index.html",
      "../public/legal/index.html",
    ]) {
      expect(readFileSync(resolve(__dirname, path)).length).toBeGreaterThan(1000);
    }
    expect(indexPath).toContain("Refund &amp; Cancellation Policy");
  });

  it("has no BOM and no double-encoded text", () => {
    for (const path of ["../public/legal/privacy/index.html", "../public/legal/terms/index.html"]) {
      const bytes = readFileSync(resolve(__dirname, path));
      expect(bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf, `${path} BOM`).toBe(
        false,
      );
      expect(bytes.toString("utf8")).not.toMatch(/Ã.|â€|Â/);
    }
  });

  it("prints no unresolved statutory placeholder on any served page", () => {
    // FSSAI is tracked by the release gate and omitted from the page until the
    // real per-outlet number exists — a customer never sees "[TO BE SUPPLIED]".
    expect(privacyHtml).not.toContain("[TO BE SUPPLIED:");
    expect(privacyHtml).not.toContain("Grievance Officer");
    expect(privacyHtml).not.toContain("Data Protection Officer");
    expect(grievanceHtml).not.toContain("[TO BE SUPPLIED:");
    expect(grievanceHtml).toContain("Within 15 days");
    expect(read("../public/legal/terms/index.html")).not.toContain("[TO BE SUPPLIED:");
    expect(read("../public/legal/terms/index.html")).not.toContain("FSSAI licence");
    expect(refundHtml).toContain("before a rider has been assigned");
  });

  it("prints only the monitored support mailbox, never an uncreated dedicated address", () => {
    // Owner decision 2026-12-16: support@ is the temporary privacy/grievance/
    // nodal contact. A dedicated privacy@/nodal@ address must not appear on a
    // served page until it exists and is monitored.
    for (const path of [
      "../public/legal/index.html",
      "../public/legal/privacy/index.html",
      "../public/legal/terms/index.html",
      "../public/legal/refund-policy/index.html",
      "../public/legal/grievance/index.html",
      "../public/legal/delete-account/index.html",
    ]) {
      const html = read(path);
      expect(html, `${path} must carry the support mailbox`).toContain("support@burgonomics.com");
      expect(html, `${path} must not print privacy@`).not.toContain("privacy@burgonomics.com");
      expect(html, `${path} must not print nodal@`).not.toContain("nodal@burgonomics.com");
    }
  });

  it("prints the verified GSTIN and partnership/no-CIN fact in the served HTML", () => {
    expect(privacyHtml).toContain("24ABHFP6677N1ZG");
    expect(privacyHtml).toContain("Not applicable (partnership firm)");
    expect(privacyHtml).not.toContain("TO BE SUPPLIED: CIN");
  });

  it("shows no reviewer warning when no page carries a placeholder", () => {
    expect(privacyHtml).not.toContain("Some statutory details are being updated");
    expect(grievanceHtml).not.toContain("Some statutory details are being updated");
    expect(read("../public/legal/terms/index.html")).not.toContain(
      "Some statutory details are being updated",
    );
    expect(refundHtml).not.toContain("Some statutory details are being updated");
  });

  it("never names the previous entities or a studio", () => {
    for (const html of [privacyHtml, refundHtml, grievanceHtml, indexPath]) {
      expect(html).not.toContain("Burgonomics Pvt Ltd");
      expect(html).not.toContain("Glassdoors");
      expect(html).not.toContain("Foodworks");
    }
  });

  it("runs no inline script, so the hosting CSP does not block the page", () => {
    // Both hosting targets send `script-src 'self'` with no 'unsafe-inline'.
    // A legal page must render as static text — an inline script here would be
    // silently blocked and, worse, would mean the copy is computed at runtime.
    for (const path of [
      "../public/legal/privacy/index.html",
      "../public/legal/terms/index.html",
      "../public/legal/refund-policy/index.html",
      "../public/legal/grievance/index.html",
      "../public/legal/index.html",
    ]) {
      expect(read(path).match(/<script\b/g), `${path} must contain no script tag`).toBeNull();
    }
  });

  it("cross-links the four documents from every page", () => {
    for (const path of [
      "../public/legal/privacy/index.html",
      "../public/legal/terms/index.html",
      "../public/legal/refund-policy/index.html",
      "../public/legal/grievance/index.html",
    ]) {
      const html = read(path);
      const others = LEGAL_DOCUMENTS.filter((document) => path.includes(document.slug) === false);
      for (const other of others) {
        expect(html, `${path} must link ${legalPublicPath(other.slug)}`).toContain(
          legalPublicPath(other.slug),
        );
      }
      expect(html).toContain('href="/legal/"');
    }
  });
});

describe("5. the app links every document, from sign-in and from the profile", () => {
  it("the sign-in screen links the terms and the privacy policy", () => {
    const login = read("../src/features/auth/components/PhoneLoginForm.tsx");
    expect(login).toContain('to="/terms"');
    expect(login).toContain('to="/privacy"');
  });

  it("the profile lists all four documents", () => {
    const profile = read("../src/routes/profile.index.tsx");
    for (const route of ["/privacy", "/terms", "/refund-policy", "/grievance"]) {
      expect(profile, `profile must link ${route}`).toMatch(new RegExp(`to:\\s*"${route}"`));
    }
  });

  it("every document route renders through the shared legal view", () => {
    for (const slug of ["privacy", "terms", "refund-policy", "grievance"]) {
      const route = read(`../src/routes/${slug}.tsx`);
      expect(route).toContain("LegalDocumentView");
    }
  });
});

describe("6. LEGAL-FACTS-NEEDED.md is generated from the same module", () => {
  it("is byte-identical to the generator output (regenerate with npm run legal:facts)", () => {
    // A hand-kept list drifts; a stale list is how a statutory gap ships.
    const committed = read("../LEGAL-FACTS-NEEDED.md");
    expect(committed, "LEGAL-FACTS-NEEDED.md is stale").toBe(renderLegalFactsMarkdown());
  });

  it("lists every missing fact with an owner, a reason and a done-when", () => {
    const markdown = renderLegalFactsMarkdown();
    for (const placeholder of LEGAL_PLACEHOLDERS) {
      expect(markdown, `missing ${placeholder.id}`).toContain(placeholder.label);
      expect(markdown).toContain(placeholder.codeLocation);
      expect(markdown).toContain(placeholder.doneWhen);
    }
    const blockingCount = LEGAL_FACTS_TO_CONFIRM.filter((fact) => fact.blocking !== false).length;
    expect(markdown).toContain(`**Status today: ${LEGAL_PLACEHOLDERS.length} facts missing`);
    expect(markdown).toContain(
      `${LEGAL_FACTS_TO_CONFIRM.length} facts unverified (${blockingCount} release-blocking).**`,
    );
    // C1 is the temporary support mailbox (operational), C2 the FSSAI blocker.
    expect(markdown).toContain("Operational monitoring note — not a release blocker.");
    expect(markdown).toContain("**BLOCKS store submission until confirmed.**");
    expect(markdown).toContain("support@burgonomics.com");
    expect(markdown).not.toContain("privacy@burgonomics.com");
    expect(markdown).not.toContain("nodal@burgonomics.com");
  });

  it("blocks the release in words the non-developer owner can act on", () => {
    const markdown = renderLegalFactsMarkdown();
    expect(markdown).toContain("Do **not** submit either app");
    expect(markdown).toContain("STORE_SUBMISSION_CHECKLIST.md");
    expect(markdown).toContain("npm run legal:facts -- --check");
  });

  it("counts the account-deletion page, so the regeneration instructions cannot omit it", () => {
    const markdown = renderLegalFactsMarkdown();
    // The generator writes index + four documents + delete-account = six files.
    // The owner-facing checklist must name the deletion page and must not tell
    // the reader to regenerate only four pages.
    expect(markdown).toContain("/legal/delete-account");
    expect(markdown).toContain("delete-account 0");
    expect(markdown).not.toContain("regenerate the four published HTML pages");
    const generator = read("../scripts/render-legal-html.ts");
    expect(generator).toContain("writes six self-contained HTML documents");
    expect(generator).not.toContain("writes five self-contained HTML documents");
    expect(generator).toContain('join(outDir, "delete-account")');
  });

  it("never prints an empty range or claims marks that no page renders", () => {
    const markdown = renderLegalFactsMarkdown();
    // With an empty placeholder inventory the range label is "none", never
    // "M1-M0", and the status sentence cannot claim the pages render marks.
    expect(markdown).not.toContain("M1-M0");
    expect(markdown).not.toContain("C1-C0");
    if (LEGAL_PLACEHOLDERS.length === 0) {
      expect(markdown).toMatch(/missing-fact inventory is\s+\*\*none\*\*/);
      expect(markdown).not.toContain("the pages currently render those marks");
      expect(markdown).toContain("No missing facts");
    } else {
      expect(markdown).toContain(`**M1-M${LEGAL_PLACEHOLDERS.length}**`);
    }
  });
});

/**
 * 7. Delivery is prepaid only; cash is a counter lane for takeaway and dine-in.
 * A phrase that describes a doorstep cash option must not survive anywhere in
 * the bundle — not even inside a sentence that qualifies or negates it, since
 * a reviewer reads a single line or a meta description out of context.
 */
const FORBIDDEN_PAYMENT_PHRASE = /cash[ -]on[ -]delivery|\bCOD\b/i;

function filesUnder(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? filesUnder(path) : [path];
  });
}

describe("7. no doorstep cash promise survives in the legal bundle", () => {
  it("walks the content module and the published pages for forbidden phrases", () => {
    const roots = [
      resolve(__dirname, "../src/features/legal/content"),
      resolve(__dirname, "../public/legal"),
    ];
    const files = roots.flatMap(filesUnder);
    // A walk that finds nothing would pass vacuously.
    expect(files.length, "legal bundle files scanned").toBeGreaterThan(4);
    const hits = files.flatMap((file) => {
      const text = readFileSync(file, "utf8");
      const match = text.match(FORBIDDEN_PAYMENT_PHRASE);
      return match ? [`${file}: ${match[0]}`] : [];
    });
    expect(hits, "the legal bundle must describe prepaid delivery only").toEqual([]);
  });

  it("pins the two real lanes in the source and the published pages", () => {
    const content = read("../src/features/legal/content/legalContent.ts");
    expect(content).toContain("Delivery: prepaid only");
    expect(content).toContain("nothing is collected by the rider");
    expect(content).toContain("takeaway and dine-in orders may be paid in cash at the counter");
    const termsHtml = read("../public/legal/terms/index.html");
    expect(termsHtml).toContain("Delivery: prepaid only");
    expect(termsHtml).toContain("Cash at the outlet counter");
    const refundHtml = read("../public/legal/refund-policy/index.html");
    expect(refundHtml).toContain("Counter cash for takeaway and dine-in");
  });
});
