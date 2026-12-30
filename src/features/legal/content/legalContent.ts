/**
 * Legal content — the single source for the four customer-facing legal
 * documents (privacy policy, terms of use, refund & cancellation policy,
 * grievance redressal).
 *
 * Two renderers read this module:
 *   1. the in-app routes (`src/routes/{privacy,terms,refund-policy,grievance}.tsx`
 *      through `features/legal/components/LegalDocumentView`), and
 *   2. the static HTML generator (`scripts/render-legal-html.ts`) that publishes
 *      stable public URLs on the Customer app's own hosting
 *      (`/legal/privacy`, `/legal/terms`, `/legal/refund-policy`,
 *      `/legal/grievance`).
 *
 * Editing this file updates both, so a store listing can never point at copy
 * that drifts from the app.
 *
 * FACTS come only from the app's own constants (`src/core/constants/app.ts`)
 * and from behaviour the code actually implements:
 *   - cancellation window: under the owner product decision of 18 Nov 2026,
 *     the customer self-serve window on the order screen
 *     (`src/routes/orders.$orderId.track.tsx`) is stage-based, not a 60-second
 *     timer: the customer can cancel in the app while the order is being
 *     prepared or earlier (placed / pending / confirmed / accepted / preparing)
 *     and before a delivery rider has been assigned. That mirrors
 *     `functions/src/modules/orders/customerCancel.ts`, which accepts up to
 *     PREPARING and refuses once a rider is assigned or the order is ready,
 *     picked up or out for delivery. Once a rider is assigned or the order is
 *     ready, the screen offers the outlet's phone number, a support ticket and
 *     email support (Help & Support) instead. An order whose payment has NOT
 *     completed additionally keeps a Cancel order action on its Order Details
 *     screen (`src/routes/orders.$orderId.index.tsx`, gated on
 *     `paymentState === "unpaid"`) for as long as it stays unpaid (and has not
 *     moved past preparation or had a rider assigned): no money moved, so no
 *     refund is involved. The copy names that route explicitly so a reviewer
 *     never sees a stated window contradict a button that is still on screen;
 *   - refund routing: a cancelled PAID order queues one refund row for human
 *     approval, then Razorpay returns the money to the original method
 *     (`functions/src/modules/orders/cancelRefundObligation.ts`);
 *   - payment lanes: Razorpay hosted checkout for prepaid delivery orders, and
 *     cash at the outlet counter for takeaway and dine-in orders.
 *
 * Two separate lists keep the documents honest:
 *   - `LEGAL_PLACEHOLDERS` — facts the app does NOT have. Each is a
 *     `[[PLACEHOLDER:…]]` token that renderers turn into a visibly marked
 *     "[TO BE SUPPLIED: …]" value, and the release checklist blocks on it.
 *   - `LEGAL_FACTS_TO_CONFIRM` - facts the app DOES print but nobody has
 *     verified against a document (the temporary support mailbox monitoring
 *     check, and the per-outlet FSSAI licence; GSTIN, registered address and
 *     the partnership/no-CIN fact were confirmed against the GST REG-06
 *     certificate on 2026-11-30). The FSSAI item blocks release; the support
 *     mailbox monitoring item is operational (owner decision 2026-12-16).
 * Both lists are mirrored in `LEGAL-FACTS-NEEDED.md`.
 */
import { APP, isUnsetRegistrationValue, legalEntityProse } from "@/core/constants/app";
import {
  CGST_RATE_PERCENT,
  GST_RATE_PERCENT,
  SGST_RATE_PERCENT,
} from "@/shared/pricing/gstDisclosure";

/** Effective date of these documents. */
export const LEGAL_EFFECTIVE_DATE = "20 November 2026";

/** Inline token syntax used inside the document text below. */
export const PLACEHOLDER_TOKEN = /\[\[PLACEHOLDER:([a-z0-9-]+)\]\]/g;

/** The visibly marked value a renderer prints in place of a token. */
export function placeholderMark(label: string): string {
  return `[TO BE SUPPLIED: ${label}]`;
}

export interface LegalPlaceholder {
  /** Token id used inside the document text. */
  id: string;
  /** Human label printed inside the marked value. */
  label: string;
  /** Who supplies the fact. */
  owner: string;
  /** Why the fact is needed. */
  why: string;
  /** Where a developer reads or writes it. */
  codeLocation: string;
  /** The concrete evidence that closes this item. */
  doneWhen: string;
}

/**
 * Facts the app needs and does not have. Keep this list and the tokens inside
 * the documents in step — a test fails on an unknown token, and on a listed
 * fact that no document uses.
 *
 * The FSSAI licence is deliberately NOT a page token: a customer-facing Terms
 * page must not print "[TO BE SUPPLIED]". It is tracked in
 * LEGAL_FACTS_TO_CONFIRM (and the release checklist) until the real per-outlet
 * number is supplied.
 */
export const LEGAL_PLACEHOLDERS: LegalPlaceholder[] = [];

export interface LegalConfirmation {
  id: string;
  label: string;
  /** The value the app prints today. */
  currentValue: string;
  owner: string;
  why: string;
  codeLocation: string;
  /** The concrete evidence that closes this item. */
  doneWhen: string;
  /**
   * Whether an unconfirmed value blocks store submission. Defaults to true;
   * the temporary support-mailbox monitoring check is operational, while the
   * per-outlet FSSAI licence remains a statutory release blocker.
   */
  blocking?: boolean;
}

/**
 * Facts the app DOES print but nobody has verified. These are not marked as
 * placeholders on the page (a value exists), yet the release checklist blocks
 * on every `blocking` item until the owner confirms it against the underlying
 * document. Owner instruction 2026-12-28: the temporary privacy/grievance/nodal
 * contact is tech@burgonomics.com (support@burgonomics.com mailbox does not
 * exist yet); its monitoring is an operational note, not a submission blocker.
 * The FSSAI licence stays the open blocker.
 */
export const LEGAL_FACTS_TO_CONFIRM: LegalConfirmation[] = [
  {
    id: "grievance-mailbox",
    label: "Privacy / grievance / nodal contact (temporary support mailbox)",
    currentValue: `${APP.grievanceEmail} (temporary legal contact; dedicated support@, privacy@ and nodal@ mailboxes not printed)`,
    owner: "Owner / Burgonomics team",
    why: "Owner instruction 2026-12-28 (Aditya Dave, WhatsApp): the company does not have a support mailbox yet, so every printed privacy, grievance and nodal request routes to tech@burgonomics.com until dedicated support@/privacy@/nodal@ mailboxes exist and are monitored. A data-deletion or grievance request that quietly bounces is the exact failure the DPDP Act penalises, so tech@ must stay monitored and answer within the printed timelines. This is an operational check, not the FSSAI release blocker.",
    codeLocation:
      "src/core/constants/app.ts — grievanceEmail and nodalEmail both currently point at tech@burgonomics.com",
    doneWhen:
      "tech@burgonomics.com is monitored and answers privacy, grievance and nodal email within the printed timelines (acknowledge within 24 hours, resolve within 15 days), recorded with its date; dedicated support@, privacy@ and nodal@ mailboxes are created later and the constants/pages updated.",
    blocking: false,
  },
  {
    id: "fssai-per-outlet",
    label: "FSSAI licence number for each outlet",
    currentValue:
      "Not configured (masked 1072XXXXXXXXXX is held in source, never rendered on customer legal pages)",
    owner: "Owner / Burgonomics team",
    why: "Indian food law requires the licence of the kitchen that prepares the food to be displayed. There is one number per outlet. A customer-facing Terms page must not print a placeholder, so the row is omitted until this is supplied; the release gate still blocks on it.",
    codeLocation:
      "src/core/constants/app.ts — fssaiLicense currently holds the masked 1072XXXXXXXXXX value",
    doneWhen:
      "Every live outlet's real 14-digit FSSAI licence number is recorded (per outlet), printed on that outlet's menu/checkout legal surface, and the masked constant is gone.",
  },
];

export type LegalBlock =
  | { kind: "paragraph"; text: string }
  | { kind: "list"; items: string[] }
  | { kind: "facts"; rows: Array<{ label: string; value: string }> }
  | { kind: "note"; text: string };

export interface LegalSection {
  id: string;
  heading: string;
  blocks: LegalBlock[];
}

export type LegalSlug = "privacy" | "terms" | "refund-policy" | "grievance";

export interface LegalDocument {
  id: string;
  /** Public slug — also the in-app route path and the `/legal/<slug>` URL. */
  slug: LegalSlug;
  title: string;
  /** One-paragraph summary shown under the title. */
  summary: string;
  sections: LegalSection[];
}

/** Identity facts the documents may print. */
export const LEGAL_IDENTITY = {
  entityProse: legalEntityProse,
  entityRegistered: APP.legalEntity,
  tradeName: APP.tradeName,
  address: APP.registeredAddress,
  supportEmail: APP.supportEmail,
  grievanceEmail: APP.grievanceEmail,
  nodalEmail: APP.nodalEmail,
  /** A masked constant is never printed as a fact — it becomes a marked value. */
  gstin: isUnsetRegistrationValue(APP.gstin)
    ? placeholderMark("GSTIN — confirm against the registration certificate")
    : APP.gstin,
  cin: isUnsetRegistrationValue(APP.cin) ? "[[PLACEHOLDER:cin]]" : APP.cin,
  /**
   * Never print a masked/placeholder FSSAI number to a customer. If the value
   * is unset the row is omitted entirely; the production release gate must
   * supply the real per-outlet number before the Terms can ship.
   */
  fssai: isUnsetRegistrationValue(APP.fssaiLicense) ? "" : APP.fssaiLicense,
} as const;

const seller = `${legalEntityProse}, trading as ${APP.tradeName}, ${APP.registeredAddress}, India`;

export const PRIVACY_POLICY: LegalDocument = {
  id: "privacy-policy",
  slug: "privacy",
  title: "Privacy Policy",
  summary:
    "What personal data the Burgonomics customer app collects, why we hold it, who processes it, how long we keep it, and how to get it corrected or erased under the Digital Personal Data Protection Act, 2023.",
  sections: [
    {
      id: "fiduciary",
      heading: "Data fiduciary and consent",
      blocks: [
        {
          kind: "paragraph",
          text: `Data Fiduciary: ${seller}. We process your data only after your free, specific, informed and unambiguous consent (DPDP Act 2023, section 6). You may withdraw consent at any time; withdrawing it does not affect processing that was lawful before withdrawal.`,
        },
        {
          kind: "paragraph",
          text: "When you change a privacy choice in the app — for example Product analytics or Personalised recommendations — the choice is saved on your device and we record the purpose, the choice, the notice version and the time on your account as evidence that the consent was given or withdrawn. That consent record is linked to your account, not to a device, and is retained only for as long as we must be able to demonstrate the choice.",
        },
        {
          kind: "facts",
          rows: [
            {
              label: "Registered entity",
              value: `${APP.legalEntity}, trading as ${APP.tradeName}`,
            },
            { label: "CIN", value: LEGAL_IDENTITY.cin },
            { label: "GSTIN", value: LEGAL_IDENTITY.gstin },
            { label: "Privacy, grievance and nodal contact", value: APP.grievanceEmail },
          ],
        },
      ],
    },
    {
      id: "collect",
      heading: "Information we collect",
      blocks: [
        {
          kind: "list",
          items: [
            "Contact information: your mobile number (used for OTP sign-in and order updates) and an optional email address you add to your profile.",
            "Profile information: your name, delivery addresses, and - only if you choose to add them in Edit Profile - your date of birth and gender.",
            "Order and transaction data: items ordered, customisation notes, order timestamps, and the payment reference returned by the payment gateway. We never receive or store your card number, UPI PIN or bank credentials.",
            "Device and usage data: app platform, IP address, and the push-notification token used to deliver order updates when notifications are enabled.",
            "Support information: messages, order references and photos you choose to attach when raising a support ticket.",
            "Location, only when you allow it: used to show the nearest outlet and to give the delivery partner the drop-off point. When you pick a point on the map or ask the app to look up your location, your precise coordinates (latitude and longitude) are sent to OpenStreetMap's Nominatim service (nominatim.openstreetmap.org) to turn that point into a readable address, and map tiles for the area shown are loaded from OpenStreetMap tile servers (tile.openstreetmap.org), which receive the tiles requested and your IP address. You can type an address instead and the app still works.",
          ],
        },
      ],
    },
    {
      id: "use",
      heading: "How we use your data",
      blocks: [
        {
          kind: "list",
          items: [
            "To take, prepare and deliver your order, and to send the kitchen ticket to the outlet's point-of-sale system.",
            "To show maps and find the nearest outlet, and — when you pick a point on a map or look up your location — to convert that point into a readable address through OpenStreetMap's Nominatim reverse-geocoding service.",
            "To process payment through an RBI-authorised payment gateway (Razorpay) for prepaid delivery orders, or to collect cash at the outlet counter for takeaway and dine-in orders.",
            "To send transactional order updates (order placed, preparing, out for delivery, delivered).",
            "To answer a support ticket or grievance you raise.",
            "To keep the accounting records the law requires (see retention below).",
          ],
        },
      ],
    },
    {
      id: "processors",
      heading: "Who processes your data",
      blocks: [
        {
          kind: "facts",
          rows: [
            {
              label: "Payments",
              value:
                "Razorpay — hosted checkout and refunds. Card and UPI credentials never reach Burgonomics.",
            },
            {
              label: "Sign-in, database, notifications",
              value: "Google Firebase, hosted in asia-south1 (Mumbai).",
            },
            {
              label: "Kitchen and point of sale",
              value: "Petpooja, at the outlet preparing your order.",
            },
            {
              label: "Delivery",
              value:
                "The courier that accepts the delivery for your order; it receives the drop-off address, the contact number for the hand-over and the order value.",
            },
            {
              label: "Geocoding and map tiles",
              value:
                "OpenStreetMap — Nominatim reverse geocoding (nominatim.openstreetmap.org) receives the precise latitude and longitude of a location you pick or look up, to convert it to a readable address; OpenStreetMap tile servers (tile.openstreetmap.org) serve the map tiles for the area shown and receive the tile requests and your IP address. These OpenStreetMap servers are outside India, so those requests are an international transfer of that location and request data (see Retention below).",
            },
          ],
        },
        {
          kind: "note",
          text: "The courier is named per order wherever the booking records one. We never name a courier brand that your order does not carry. Google, Razorpay and delivery partners may access data from outside India for support, fraud prevention and payment operations; the OpenStreetMap requests above are a separate international transfer of location and request data.",
        },
      ],
    },
    {
      id: "payments",
      heading: "Payment and card security",
      blocks: [
        {
          kind: "paragraph",
          text: "Online payments are handled directly by Razorpay in compliance with PCI-DSS and RBI requirements. Burgonomics does not store your credit or debit card numbers, UPI PIN or bank account credentials. Counter cash for takeaway and dine-in orders involves no online payment data at all.",
        },
      ],
    },
    {
      id: "rights",
      heading: "Your rights, correction, nomination and deletion",
      blocks: [
        {
          kind: "paragraph",
          text: "Under the DPDP Act you may access your data, correct it from Profile → Edit Profile, nominate another person to exercise your rights in the event of death or incapacity, and request erasure. You can delete your account from Profile → Settings → Delete Account, or by writing to the monitored privacy contact below. Deletion is immediate except for records we must keep: order invoices are retained for 8 years under our own retention policy (GST law requires records to be kept for at least 6 years from the due date for the annual return), then anonymised.",
        },
      ],
    },
    {
      id: "retention",
      heading: "Retention and storage location",
      blocks: [
        {
          kind: "list",
          items: [
            "Order invoices: 8 years after the order under our own retention policy, then anonymised. GST law separately requires records to be kept for at least 6 years (72 months) from the due date for the annual return, so our retention period is longer than that statutory minimum.",
            "Profile and saved addresses: until you erase them or delete your account.",
            "One-time-password logs: 180 days, without the code itself.",
            "Support tickets: 3 years.",
            "Storage: Google Firebase in asia-south1 (Mumbai), India. International transfer: the OpenStreetMap requests described above are sent to OpenStreetMap servers outside India — precise coordinates to nominatim.openstreetmap.org for reverse geocoding when you pick or look up a location, and map-tile requests (with your IP address) to tile.openstreetmap.org when a map is shown. That is an international transfer of the location and request data involved in those requests.",
          ],
        },
      ],
    },
    {
      id: "grievance",
      heading: "Grievance redressal and nodal contact (IT Rules, 2021)",
      blocks: [
        {
          kind: "facts",
          rows: [
            {
              label: "Privacy, grievance and nodal contact",
              value: APP.grievanceEmail,
            },
            { label: "Address", value: APP.registeredAddress },
            // No dedicated officer role is appointed; the owner decision
            // (2026-12-16) routes privacy and data-protection queries to the
            // monitored support mailbox. Never print an officer title.
            { label: "Privacy & data protection queries", value: APP.grievanceEmail },
            {
              label: "Service level",
              value:
                "Acknowledgement within 24 hours; resolution within 15 days (IT Rules 2021, rule 3(2)).",
            },
            {
              label: "Data Protection Board escalation",
              value:
                "If a grievance about your personal data remains unresolved, you may complain to the Data Protection Board of India under the Digital Personal Data Protection Act, 2023.",
            },
          ],
        },
      ],
    },
  ],
};

export const TERMS_OF_USE: LegalDocument = {
  id: "terms-of-use",
  slug: "terms",
  title: "Terms of Use",
  summary:
    "The contract between you and Burgonomics when you order through the customer app: acceptance, pricing, payment, cancellation, refunds and the statutory seller disclosure.",
  sections: [
    {
      id: "acceptance",
      heading: "Ordering and acceptance",
      blocks: [
        {
          kind: "paragraph",
          text: "Placing an order through the Burgonomics app is an offer to buy the items at the prices shown. The contract forms when the outlet accepts the order and raises its kitchen ticket. Until then the order may be refused — for example when an item has sold out, or when no courier can serve your address — and the app tells you.",
        },
      ],
    },
    {
      id: "pricing",
      heading: "Pricing, taxes and delivery",
      blocks: [
        {
          kind: "paragraph",
          text: `All prices are in Indian Rupees and exclude GST. GST at ${GST_RATE_PERCENT}% (CGST ${CGST_RATE_PERCENT}% + SGST ${SGST_RATE_PERCENT}%) is added at checkout, including on the packaging fee, and is shown in the bill breakup before you pay. Checkout shows the full breakup: item total, less any coupon discount, plus packaging and any delivery fee, plus GST — that is the amount you pay. The packaging charge is set by the outlet. The delivery fee is a live price from our delivery partner for your address and order, shown before you pay. If no delivery partner can serve your address, delivery is not available for that order. We deliver within India only.`,
        },
      ],
    },
    {
      id: "payment",
      heading: "Payment methods",
      blocks: [
        {
          kind: "list",
          items: [
            "Delivery: prepaid only — card, UPI, netbanking or wallet through the Razorpay hosted checkout the app opens, before the kitchen accepts the order.",
            "At the doorstep: nothing is collected by the rider. There is no option to pay the rider for a delivery order.",
            "Cash at the outlet counter: takeaway and dine-in orders may be paid in cash at the counter, including orders staff place for a walk-in customer.",
          ],
        },
        {
          kind: "paragraph",
          text: "A counter-cash order is confirmed when the outlet accepts it, not when cash changes hands. A delivery order does not reach the kitchen until the payment gateway confirms the payment.",
        },
      ],
    },
    {
      id: "cancellation",
      heading: "Cancellation and refunds",
      blocks: [
        {
          kind: "paragraph",
          text: "You can cancel an order yourself from its order screen while the order is being prepared or earlier (placed, pending, confirmed, accepted or preparing — before it is marked ready) and before a delivery rider has been assigned to it, however much time has passed since you placed it. No cancellation fee applies inside that window. Once a delivery rider has been assigned, or once the order is ready, the screen stops offering the Cancel button and gives you the outlet's phone number and Help & Support options (a support ticket or email) instead; contact the store or Help & Support and the store then decides what can still be done. Our server enforces the same rule and refuses a customer cancellation once a rider has been assigned to the order, or once the order is ready, picked up or out for delivery. If the order was paid online, cancelling queues a refund request that is released once the store confirms it, as set out in the Refund & Cancellation Policy, which forms part of these terms. An order whose payment has not completed is not bound by those payment terms, but follows the same stage and rider limits: its Order Details screen keeps offering Cancel order for as long as the order stays unpaid and has not moved past preparation or had a delivery partner assigned, and cancelling it involves no refund because nothing was charged. Once the payment completes, the status and rider rules above apply to that order.",
        },
        {
          kind: "note",
          text: "The cancellation action is server-side: it re-checks ownership, the order's current status and whether a rider is assigned before writing anything, so a second tap or a second device cannot double-cancel.",
        },
      ],
    },
    {
      id: "seller",
      heading: "Seller disclosure (Consumer Protection E-Commerce Rules, 2020)",
      blocks: [
        {
          kind: "facts",
          rows: [
            { label: "Seller", value: `${legalEntityProse}, trading as ${APP.tradeName}` },
            { label: "Registered address", value: APP.registeredAddress },
            { label: "CIN", value: LEGAL_IDENTITY.cin },
            { label: "GSTIN", value: LEGAL_IDENTITY.gstin },
            { label: "FSSAI licence", value: LEGAL_IDENTITY.fssai },
            {
              label: "Helpline",
              value: `${APP.supportEmail}, or the in-app Help & Support channel`,
            },
            {
              label: "Food promise",
              value: "Vegetarian items, prepared in our kitchens.",
            },
          ],
        },
      ],
    },
    {
      id: "support",
      heading: "Support and governing law",
      blocks: [
        {
          kind: "paragraph",
          text: `Questions about an order or these terms: ${APP.supportEmail}, or the in-app Help & Support channel. These terms are governed by the laws of India; disputes are subject to the jurisdiction of the courts at Ahmedabad, Gujarat.`,
        },
      ],
    },
  ],
};

export const REFUND_POLICY: LegalDocument = {
  id: "refund-policy",
  slug: "refund-policy",
  title: "Refund & Cancellation Policy",
  summary:
    "When you can cancel, what happens once a rider is assigned, and how money comes back for prepaid delivery orders and for takeaway or dine-in orders paid in cash at the counter.",
  sections: [
    {
      id: "cancel-window",
      heading: "When you can cancel in the app",
      blocks: [
        {
          kind: "paragraph",
          text: "Your order screen shows a Cancel button while the order is being prepared or earlier (placed, pending, confirmed, accepted or preparing — before it is marked ready) and before a rider has been assigned to the order. The button stays available as long as those stage and rider conditions hold, however many minutes have passed since you placed the order. Tap it and the order is cancelled on the server, not only on your phone, so the kitchen and the courier see the same state. If a delivery partner was assigned or the order moved past preparation before your tap reached the server, the server refuses the cancellation and tells you to contact the store.",
        },
        {
          kind: "paragraph",
          text: "An order whose payment never completed is separate from that rule: its Order Details screen keeps offering Cancel order for as long as the order stays unpaid — and, like any order, only until the store has moved it past preparation or assigned a delivery partner. Cancelling an unpaid order involves no refund because nothing was charged. Once the payment completes, the status and rider rules above apply to that order.",
        },
        {
          kind: "list",
          items: [
            "No fee is charged for a cancellation inside this window.",
            "Once a delivery rider has been assigned, or once the order is marked ready, the app stops offering self-serve cancellation: the Cancel button is replaced by the outlet's phone number and Help & Support options (a support ticket and email support). Contact the store or Help & Support; the store then decides what can still be done.",
            "Behind the app, the server also refuses a customer cancellation once the order is ready, picked up or out for delivery, or once a rider has been assigned.",
            "A cancelled order is cancelled on the server, not only on your phone, so the kitchen and the courier see the same state.",
            "For a cancelled paid order, a refund request is queued and is released only after the store confirms and approves it — it is not an instant automatic payout.",
          ],
        },
        {
          kind: "note",
          text: "The app shows the Cancel button from the order's current status and rider-assignment fields, never from an in-memory timer. The server makes the final decision when you tap: it re-checks ownership, the order's current status and whether a rider is assigned.",
        },
      ],
    },
    {
      id: "refund-online",
      heading: "Refunds for online payments",
      blocks: [
        {
          kind: "paragraph",
          text: "When a paid order is cancelled, a refund request is raised against the captured payment and returned to the original payment method through Razorpay. A refund is released after the store reviews the request — a deliberate human check, not an automatic payout — and once released it usually reaches your account within 5–7 business days, depending on your bank.",
        },
        {
          kind: "list",
          items: [
            "Partial refunds are possible where only part of the order is affected.",
            "If a payment is captured but the order cannot be created, or is cancelled before payment confirmation, the amount is returned in full.",
            "A refund cannot be redirected to a different card, UPI ID or bank account; it always returns to the method that paid.",
          ],
        },
      ],
    },
    {
      id: "refund-cash",
      heading: "Counter cash for takeaway and dine-in",
      blocks: [
        {
          kind: "paragraph",
          text: "A takeaway or dine-in order cancelled before payment at the counter has taken no money, so there is nothing to refund.",
        },
        {
          kind: "paragraph",
          text: "If counter cash was collected and the order cannot be fulfilled, the outlet refunds it at the counter. The app records the payment but cannot move counter cash back to you.",
        },
      ],
    },
    {
      id: "missing-wrong",
      heading: "Missing, wrong or spoiled items",
      blocks: [
        {
          kind: "paragraph",
          text: "If an order arrives damaged, incomplete or incorrect, raise a support ticket from the order screen and attach photos where you can. The store reviews the ticket, and a full or partial refund follows the route above depending on how the order was paid.",
        },
      ],
    },
    {
      id: "contacts",
      heading: "Who to contact",
      blocks: [
        {
          kind: "facts",
          rows: [
            {
              label: "Order help",
              value: "Order screen → Report Issue, or Help & Support in the app",
            },
            { label: "Email", value: APP.supportEmail },
            {
              label: "Grievance",
              value: `${APP.grievanceEmail} — see the Grievance Redressal page`,
            },
          ],
        },
      ],
    },
  ],
};

export const GRIEVANCE_POLICY: LegalDocument = {
  id: "grievance",
  slug: "grievance",
  title: "Grievance Redressal",
  summary:
    "How to complain about an order, a payment or your personal data, where the complaint goes, and the timelines that apply under the IT Rules 2021 and the DPDP Act 2023.",
  sections: [
    {
      id: "officer",
      heading: "Grievance contact",
      blocks: [
        {
          kind: "paragraph",
          text: "Every complaint about the Burgonomics app goes to one monitored mailbox that is worked daily, and the same mailbox is the statutory contact for the IT Rules 2021 and the DPDP Act 2023.",
        },
        {
          kind: "facts",
          rows: [
            {
              label: "Email (privacy, grievance and nodal contact)",
              value: APP.grievanceEmail,
            },
            { label: "Address", value: APP.registeredAddress },
            { label: "Privacy & data protection queries", value: APP.grievanceEmail },
          ],
        },
      ],
    },
    {
      id: "how",
      heading: "How to raise a complaint",
      blocks: [
        {
          kind: "list",
          items: [
            "Fastest for an order problem: the order screen's Report Issue button or Help & Support, which links the complaint to that order and its payment.",
            "For a payment or refund: keep the order number and the payment reference on the receipt, and say which method you paid with.",
            "For personal data — access, correction, nomination or erasure: email the grievance mailbox, or use Profile → Settings → Delete Account for full erasure.",
            "You may also write by post to the address above.",
          ],
        },
      ],
    },
    {
      id: "timelines",
      heading: "What happens next",
      blocks: [
        {
          kind: "facts",
          rows: [
            { label: "Acknowledgement", value: "Within 24 hours of receipt." },
            { label: "Resolution", value: "Within 15 days (IT Rules 2021, rule 3(2))." },
            {
              label: "If unresolved",
              value:
                "You may escalate in writing to the contact above; the complaint and its history move with it.",
            },
            {
              label: "Data Protection Board escalation",
              value:
                "For a grievance about your personal data that remains unresolved, you may complain to the Data Protection Board of India under the Digital Personal Data Protection Act, 2023.",
            },
            {
              label: "Data erasure",
              value:
                "Immediate, except for records we must keep: order invoices are retained for 8 years under our own retention policy (GST law requires at least 6 years from the due date for the annual return), then anonymised.",
            },
          ],
        },
      ],
    },
    {
      id: "scope",
      heading: "What this covers",
      blocks: [
        {
          kind: "paragraph",
          text: "Late, missing or wrong orders; food quality; payment and refund failures; app access problems; and any question about how your personal data is handled. A complaint about a specific outlet is still handled here — the grievance desk routes it to the outlet and keeps the timeline.",
        },
      ],
    },
  ],
};

/** All four documents, in the order the profile lists them. */
export const LEGAL_DOCUMENTS: LegalDocument[] = [
  PRIVACY_POLICY,
  TERMS_OF_USE,
  REFUND_POLICY,
  GRIEVANCE_POLICY,
];

export const LEGAL_DOCUMENTS_BY_SLUG: Record<LegalSlug, LegalDocument> = {
  privacy: PRIVACY_POLICY,
  terms: TERMS_OF_USE,
  "refund-policy": REFUND_POLICY,
  grievance: GRIEVANCE_POLICY,
};

/** Public URL path for a document on the Customer app's own hosting. */
export function legalPublicPath(slug: LegalSlug): string {
  return `/legal/${slug}`;
}

/** In-app route path for a document. */
export function legalRoutePath(slug: LegalSlug): string {
  return `/${slug}`;
}
