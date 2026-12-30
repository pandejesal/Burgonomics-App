/** The monitored customer support mailbox (owner instruction 2026-12-28). */
const SUPPORT_EMAIL = "tech@burgonomics.com";

export const APP = {
  name: "BURGONOMICS",
  // Single-sourced display version — settings/about footers render
  // APP.version instead of hardcoding it in each route.
  version: "1.0.1",
  tagline: "The House of DAMN GOOD BURGERS!!",
  vegPromise: "100% Pure Veg",
  supportEmail: SUPPORT_EMAIL,
  // Official franchise-deck WhatsApp line (+91 63576 80401). It is NOT an
  // order-support channel; the support screen labels it "Franchise enquiries".
  supportWhatsApp: "+91 63576 80401",
  // Owner instruction 2026-12-28 (Aditya Dave, WhatsApp): the company does not
  // have a support mailbox yet and asked us to use tech@burgonomics.com until
  // it exists (supersedes the 2026-12-16 support@burgonomics.com placeholder).
  // Every printed privacy, grievance and nodal request routes here until
  // dedicated support@/privacy@/nodal@ mailboxes are created and monitored.
  // Keep the keys distinct here — legal surfaces read them by role — and swap
  // the values when real mailboxes exist. Never print an unmonitored address.
  grievanceEmail: SUPPORT_EMAIL,
  nodalEmail: SUPPORT_EMAIL,
  currency: "INR",
  locale: "en-IN",
  // Registration IDs: populate with the real filings when available. Values
  // still carrying the X-mask placeholder are treated as unset — customer-
  // facing legal/invoice surfaces must omit those rows, never print filler
  // (P1-7). `cin` is intentionally empty: the GST certificate names a
  // partnership, so no CIN applies unless a company is incorporated.
  legalEntity: "PANCHTATVA FOODS",
  tradeName: "Burgonomics",
  registeredAddress:
    "A-802, Unicus Shyamal, Shyamal Cross Road, Satellite, Ahmedabad, Gujarat 380015",
  // Constitution: Partnership (GST REG-06, GSTIN 24ABHFP6677N1ZG). A
  // partnership firm has no CIN; print the fact rather than a blank field.
  cin: "Not applicable (partnership firm)",
  fssaiLicense: "1072XXXXXXXXXX",
  gstin: "24ABHFP6677N1ZG",
} as const;

/**
 * True when a registration/contact value is absent or still carries the
 * X-mask placeholder. Use before rendering statutory disclosures (P1-7).
 */
export const isUnsetRegistrationValue = (value: string | undefined): boolean =>
  !value || /X{4,}/i.test(value);

/**
 * `APP.legalEntity` in prose case ("Panchtatva Foods"). Legal surfaces write
 * the registered entity in running text, and deriving it here keeps the name
 * single-sourced — no screen retypes it.
 */
export const legalEntityProse: string = APP.legalEntity
  .toLowerCase()
  .replace(/(^|\s)\S/g, (word) => word.toUpperCase());
