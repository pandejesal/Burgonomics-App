/**
 * Static HTML publisher for the legal pages.
 *
 * The store listings need a STABLE PUBLIC URL, not only an in-app screen. The
 * Customer app's own hosting is the only surface this package owns — the
 * marketing domain burgonomics.com is explicitly out of scope for this wave —
 * so this script writes six self-contained HTML documents under `public/`:
 *
 *   public/legal/index.html
 *   public/legal/privacy/index.html
 *   public/legal/terms/index.html
 *   public/legal/refund-policy/index.html
 *   public/legal/grievance/index.html
 *   public/legal/delete-account/index.html
 *
 * Because they sit in `public/`, both Vite configs (`dist` and `dist/mobile`)
 * ship them, and both hosting targets serve them at
 *   <host>/legal/privacy   <host>/legal/terms   …
 * before the SPA catch-all rewrite (Firebase Hosting prefers a real static file
 * over `** → /index.html`).
 *
 * The text comes from `src/features/legal/content/legalContent.ts` — the same
 * module the in-app routes render — so the public page and the in-app page
 * cannot disagree. The account-deletion page is the exception: it has no in-app
 * twin, so its copy is authored in this script. Run automatically by `prebuild` /
 * `prebuild:mobile`; run it by hand with `npx tsx scripts/render-legal-html.ts`.
 *
 * `--check` (W8-R2-F6) renders the same documents IN MEMORY and byte-compares
 * them with the committed files under `public/legal/`, without writing anything.
 * It exits non-zero and lists every stale/missing/extra page, so CI can prove
 * the committed HTML matches the current legal source BEFORE a build's prebuild
 * step silently regenerates it. Without this gate a committed page could drift
 * from the legal content module for a whole release.
 */
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  LEGAL_DOCUMENTS,
  LEGAL_EFFECTIVE_DATE,
  LEGAL_IDENTITY,
  legalPublicPath,
  type LegalDocument,
} from "../src/features/legal/content/legalContent";
import { PLACEHOLDER_LABELS } from "../src/features/legal/placeholders";
import { renderLegalDocument } from "../src/features/legal/renderLegal";

const ROOT = resolve(import.meta.dirname, "..");
const OUT = join(ROOT, "public", "legal");

const escapeHtml = (value: string): string =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

/** A marked, unsupplied fact is styled so nobody mistakes it for a value. */
const renderValue = (value: string): string =>
  escapeHtml(value).replace(
    /\[TO BE SUPPLIED: [^\]]*\]/g,
    (mark) => `<mark class="missing">${mark}</mark>`,
  );

const STYLES = `
:root { color-scheme: light dark; }
* { box-sizing: border-box; }
body {
  margin: 0 auto; max-width: 760px; padding: 32px 20px 72px;
  font: 16px/1.65 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif;
  color: #101010; background: #ffffff;
}
h1 { font-size: 28px; line-height: 1.25; margin: 0 0 6px; }
h2 { font-size: 18px; margin: 28px 0 10px; }
p, li { margin: 0 0 10px; }
ul { padding-left: 22px; }
dl { margin: 0; }
dt { font-weight: 600; margin-top: 10px; }
dd { margin: 2px 0 0; }
.meta { color: #555; font-size: 14px; margin-bottom: 24px; }
.note { background: #f4f6f4; border-radius: 10px; padding: 12px 14px; }
.warn {
  border: 1px solid #b26b00; background: #fff4e0; border-radius: 10px;
  padding: 14px 16px; margin-bottom: 22px;
}
.missing { background: #ffe680; padding: 0 4px; border-radius: 4px; font-weight: 600; }
nav ul { list-style: none; padding: 0; }
nav li { margin: 0 0 8px; }
a, nav a, footer a { color: #0e4825; }
footer { margin-top: 40px; padding-top: 16px; border-top: 1px solid #dcdcdc; font-size: 14px; color: #555; }
@media (prefers-color-scheme: dark) {
  body { color: #f2f2f2; background: #121212; }
  a, nav a, footer a { color: #7fd7a5; }
  .note { background: #1d1f1d; }
  .warn { background: #33270f; border-color: #8a6a1f; }
  .missing { background: #7a6400; color: #fff; }
  footer { border-color: #333; color: #a8a8a8; }
}
`;

const pageHeader = (title: string, missing: number): string => `
<header>
  <nav aria-label="Breadcrumb"><a href="/legal/">Burgonomics — Legal</a></nav>
  <h1>${escapeHtml(title)}</h1>
  <p class="meta">${escapeHtml(LEGAL_IDENTITY.entityRegistered)} (trading as ${escapeHtml(
    LEGAL_IDENTITY.tradeName,
  )}) · Effective ${escapeHtml(LEGAL_EFFECTIVE_DATE)}</p>
</header>
${
  missing > 0
    ? `<div class="warn" role="status"><strong>Some statutory details are being updated.</strong> ${
        missing === 1
          ? "One required detail is still being confirmed and is marked below."
          : `${missing} required details are still being confirmed and are marked below.`
      } Everything else on this page is current.</div>`
    : ""
}`;

const pageFooter = (): string => {
  // Owner decision 2026-12-16: privacy, grievance and nodal requests route to
  // the same monitored mailbox while dedicated mailboxes do not exist. Print
  // one line when they match, and keep the two-line form ready for the day
  // the dedicated addresses land.
  const contactLine =
    LEGAL_IDENTITY.grievanceEmail === LEGAL_IDENTITY.supportEmail
      ? `Support, privacy &amp; grievance: ${escapeHtml(LEGAL_IDENTITY.grievanceEmail)}`
      : `Support: ${escapeHtml(LEGAL_IDENTITY.supportEmail)} · Grievance: ${escapeHtml(
          LEGAL_IDENTITY.grievanceEmail,
        )}`;
  return `
<footer>
<p>Seller: ${escapeHtml(LEGAL_IDENTITY.entityProse)}, trading as ${escapeHtml(
    LEGAL_IDENTITY.tradeName,
  )}, ${escapeHtml(LEGAL_IDENTITY.address)}, India.</p>
<p>${contactLine}</p>
</footer>
`;
};

function renderDocumentHtml(document: LegalDocument): string {
  const rendered = renderLegalDocument(document, PLACEHOLDER_LABELS);
  const sections = rendered.sections
    .map((section) => {
      const blocks = section.blocks
        .map((block) => {
          if (block.kind === "list") {
            return `<ul>${(block.items ?? [])
              .map((item) => `<li>${renderValue(item)}</li>`)
              .join("")}</ul>`;
          }
          if (block.kind === "facts") {
            return `<dl>${(block.rows ?? [])
              .map((row) => `<dt>${escapeHtml(row.label)}</dt><dd>${renderValue(row.value)}</dd>`)
              .join("")}</dl>`;
          }
          if (block.kind === "note") {
            return `<p class="note">${renderValue(block.text ?? "")}</p>`;
          }
          return `<p>${renderValue(block.text ?? "")}</p>`;
        })
        .join("\n");
      return `<section id="${escapeHtml(section.id)}"><h2>${escapeHtml(
        section.heading,
      )}</h2>\n${blocks}\n</section>`;
    })
    .join("\n");

  const nav = LEGAL_DOCUMENTS.filter((other) => other.slug !== document.slug)
    .map(
      (other) => `<li><a href="${legalPublicPath(other.slug)}">${escapeHtml(other.title)}</a></li>`,
    )
    .join("");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(document.title)} — Burgonomics</title>
<meta name="description" content="${escapeHtml(rendered.summary)}" />
<meta name="robots" content="index,follow" />
<style>${STYLES}</style>
</head>
<body>
${pageHeader(document.title, rendered.placeholderIds.length)}
<p>${renderValue(rendered.summary)}</p>
${sections}
${pageFooter()}
<nav><ul>${nav}</ul></nav>
</body>
</html>
`;
}

function renderIndexHtml(): string {
  const items = LEGAL_DOCUMENTS.map(
    (document) =>
      `<li><a href="${legalPublicPath(document.slug)}">${escapeHtml(
        document.title,
      )}</a> — ${escapeHtml(document.summary)}</li>`,
  ).join("\n");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Legal — Burgonomics</title>
<meta name="description" content="Privacy Policy, Terms of Use, Refund &amp; Cancellation Policy and Grievance Redressal for the Burgonomics customer app." />
<style>${STYLES}</style>
</head>
<body>
${pageHeader("Legal documents", 0)}
<p>These pages are the customer-facing legal documents for the Burgonomics ordering app. They are
also available inside the app from Profile → More.</p>
<nav><ul>${items}
<li><a href="/legal/delete-account">Delete your account</a> — how to request deletion of your Burgonomics account and what happens to your data.</li></ul></nav>
${pageFooter()}
</body>
</html>
`;
}

/**
 * Public web page for Google Play's account-deletion URL requirement. Kept as
 * a standalone static document (not a fifth entry in LEGAL_DOCUMENTS) so the
 * legal document set/route count stays unchanged while the Play Console can
 * point at a real, hosted URL: <host>/legal/delete-account.
 */
function renderDeleteAccountHtml(): string {
  const support = escapeHtml(LEGAL_IDENTITY.supportEmail);
  const grievance = escapeHtml(LEGAL_IDENTITY.grievanceEmail);
  // Owner decision 2026-12-16: while the dedicated mailbox does not exist,
  // print the single monitored support address rather than a duplicate link.
  const deletionContact =
    LEGAL_IDENTITY.grievanceEmail === LEGAL_IDENTITY.supportEmail
      ? `<a href="mailto:${support}">${support}</a>`
      : `<a href="mailto:${support}">${support}</a> (or <a href="mailto:${grievance}">${grievance}</a>)`;
  const privacyContact =
    LEGAL_IDENTITY.grievanceEmail === LEGAL_IDENTITY.supportEmail
      ? `<a href="mailto:${support}">${support}</a>`
      : `<a href="mailto:${grievance}">${grievance}</a>`;
  const nav = [...LEGAL_DOCUMENTS]
    .map(
      (other) => `<li><a href="${legalPublicPath(other.slug)}">${escapeHtml(other.title)}</a></li>`,
    )
    .join("");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Delete your account — Burgonomics</title>
<meta name="description" content="Request deletion of your Burgonomics customer account and personal data." />
<meta name="robots" content="index,follow" />
<style>${STYLES}</style>
</head>
<body>
${pageHeader("Delete your account", 0)}
<p>This page explains how customers of the Burgonomics ordering app can request deletion of their account and personal data. Burgonomics is operated by ${escapeHtml(LEGAL_IDENTITY.entityProse)}, trading as ${escapeHtml(LEGAL_IDENTITY.tradeName)}, ${escapeHtml(LEGAL_IDENTITY.address)}, India.</p>

<section id="in-app">
<h2>Option 1 — Delete your account in the app (fastest)</h2>
<ol>
<li>Open the Burgonomics app and sign in to the account you want to delete.</li>
<li>Go to <strong>Profile → Settings → Delete Account</strong>.</li>
<li>Confirm the deletion. If you have not signed in recently, the app will ask you to verify your phone number again first.</li>
</ol>
<p>Your account and personal profile are deleted immediately. Records we keep for tax and accounting purposes are retained securely and then anonymised: order invoices are kept for 8 years under our own retention policy, and GST law requires records to be kept for at least 6 years (72 months) from the due date for the annual return, so our period is longer than that minimum. Retained records are not used for marketing or profiling.</p>
</section>

<section id="by-email">
<h2>Option 2 — Request deletion by email</h2>
<p>If you no longer have the app installed, email ${deletionContact} from the phone number or email address registered to the account, with the subject <strong>“Account Deletion Request”</strong>. Tell us the registered phone number so we can locate the account. We may ask you to verify ownership of the account before we act on the request; a request from someone who cannot verify ownership will not be processed.</p>
</section>

<section id="what-is-deleted">
<h2>What is deleted</h2>
<ul>
<li>Your profile details: name, phone number, email address (if provided), date of birth or gender (if provided), and saved delivery addresses.</li>
<li>Your app preferences, saved cart, favourite items, and support-ticket personal details.</li>
<li>Your device push-notification token and notification preferences.</li>
<li>Order history is deleted or anonymised so it no longer identifies you; order invoices are kept for our 8-year retention period (longer than the 6-year minimum GST law sets from the annual-return due date) and then anonymised.</li>
</ul>
</section>

<section id="what-is-kept">
<h2>What is kept, and why</h2>
<p>Tax invoices and payment records are kept for 8 years as our retention policy. GST law requires records to be kept for at least 6 years (72 months) from the due date for the annual return; our 8-year period is longer than that statutory minimum. Fraud-prevention, dispute or legal-hold records may be kept where the law requires it. These records are restricted to authorised staff and our processors (for example Firebase, Razorpay, Petpooja and delivery partners) only for the purpose of running the service and meeting legal obligations.</p>
</section>

<section id="timing">
<h2>Timing and questions</h2>
<p>In-app deletion takes effect immediately. For email requests, we verify ownership and then complete deletion; you will receive a confirmation when it is done. For privacy questions or complaints, contact ${privacyContact}. See also our <a href="/legal/privacy">Privacy Policy</a> and <a href="/legal/grievance">Grievance Redressal</a> pages.</p>
</section>

<section id="partner-staff">
<h2>Burgonomics Partner staff accounts</h2>
<p>If you use the Burgonomics Partner operations app as a staff member, you can delete your own staff account in the app from <strong>Settings → Delete my account</strong> (you will be asked to confirm your password), or email <a href="mailto:${support}">${support}</a> from your registered staff email address with the subject <strong>“Account Deletion Request”</strong>. Your account profile and access are removed; order, ticket and audit records needed for the brand’s legal and accounting obligations may be retained as described above. Brand owners can also remove staff access from the Users screen at any time.</p>
</section>

${pageFooter()}
<nav><ul>${nav}</ul></nav>
</body>
</html>
`;
}

/** One rendered page: its path relative to `public/legal` and its exact bytes. */
export interface RenderedLegalPage {
  readonly relativePath: string;
  readonly content: string;
}

/** Report paths with `/` separators on every platform (stable CI messages). */
const posixPath = (value: string): string => value.split("\\").join("/");

/**
 * Render every legal page into memory (no filesystem writes).
 *
 * The single source of truth for both the writer below and `--check`, so a
 * stale committed page can never be excused by a second, drifting renderer.
 */
export function renderLegalHtml(): RenderedLegalPage[] {
  return [
    { relativePath: "index.html", content: renderIndexHtml() },
    ...LEGAL_DOCUMENTS.map((document) => ({
      relativePath: join(document.slug, "index.html"),
      content: renderDocumentHtml(document),
    })),
    { relativePath: join("delete-account", "index.html"), content: renderDeleteAccountHtml() },
  ];
}

export function generateLegalHtml(outDir: string = OUT): string[] {
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  const written: string[] = [];
  for (const page of renderLegalHtml()) {
    const target = join(outDir, page.relativePath);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, page.content);
    written.push(target);
  }

  // Fail closed if the Play-Console account-deletion page ever drops out of the
  // rendered set: the store listing points at /legal/delete-account and the
  // owner-facing deregistration checklist names it explicitly.
  if (!written.some((file) => file.startsWith(join(outDir, "delete-account")))) {
    throw new Error("renderLegalHtml must include the delete-account page");
  }

  return written;
}

/** Every `.html` file under `outDir`, relative to it (for the extra-page check). */
function committedHtmlFiles(outDir: string): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".html")) found.push(relative(outDir, full));
    }
  };
  walk(outDir);
  return found.sort();
}

/**
 * Compare the committed pages with the current legal source. Returns one
 * human-readable line per drift; an empty array means the tree is up to date.
 * Read-only: nothing is created, overwritten or deleted in check mode.
 */
export function checkLegalHtml(outDir: string = OUT): string[] {
  const rendered = renderLegalHtml();
  const problems: string[] = [];

  for (const page of rendered) {
    const file = join(outDir, page.relativePath);
    let committed: string;
    try {
      committed = readFileSync(file, "utf8");
    } catch {
      problems.push(`${posixPath(page.relativePath)}: MISSING (the generator would create it)`);
      continue;
    }
    if (committed !== page.content) {
      problems.push(`${posixPath(page.relativePath)}: STALE (does not match the legal source)`);
    }
  }

  const expected = new Set(rendered.map((page) => page.relativePath));
  for (const extra of committedHtmlFiles(outDir)) {
    if (!expected.has(extra)) {
      problems.push(`${posixPath(extra)}: EXTRA (the generator would delete it)`);
    }
  }

  return problems;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes("--check")) {
    const problems = checkLegalHtml();
    if (problems.length > 0) {
      console.error(
        `legal:html: ${problems.length} committed page(s) out of date with the legal source:`,
      );
      for (const problem of problems) console.error(`  - ${problem}`);
      console.error("legal:html: run `npm run legal:html` and commit the regenerated pages.");
      process.exit(1);
    }
    console.log(`legal:html: ${renderLegalHtml().length} committed pages are up to date`);
  } else {
    const files = generateLegalHtml();
    console.log(`legal pages: wrote ${files.length} files under ${OUT}`);
  }
}
