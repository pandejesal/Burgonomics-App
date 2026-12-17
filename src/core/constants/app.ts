/** The monitored customer support mailbox. */
const SUPPORT_EMAIL = "support@burgonomics.com";

export const APP = {
  name: "BURGONOMICS",
  // Single-sourced display version — settings/about footers render
  // APP.version instead of hardcoding it in each route.
  version: "1.0.0",
  tagline: "The House of DAMN GOOD BURGERS!!",
  vegPromise: "100% Pure Veg",
  supportEmail: SUPPORT_EMAIL,
  // Official franchise-deck WhatsApp line (+91 63576 80401). It is NOT an
  // order-support channel; the support screen labels it "Franchise enquiries".
  supportWhatsApp: "+91 63576 80401",
  // Owner decision 2026-12-16: dedicated privacy@/nodal@ mailboxes do not
  // exist yet, so every printed privacy, grievance and nodal request routes
  // to the monitored support mailbox. Keep the keys distinct here — legal
  // surfaces read them by role — and swap the values when the dedicated
  // mailboxes are created. Never print an unmonitored address.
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
  minTouchTargetDp: 48,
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
