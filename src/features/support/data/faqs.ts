/**
 * Help centre FAQs — LOCAL content, no network call, nothing invented.
 *
 * There is no GET /v1/support/faqs route (the /v1/support/* family never
 * existed), so the old call only produced a spinner and then an error on the
 * page every App Store reviewer opens.
 *
 * HARD RULE: every answer below restates something the app already says or
 * already does. Each item cites its source; if a fact is not stated somewhere
 * in the app, the question is not here. Notably ABSENT (deliberately):
 *  - delivery areas or serviceable pin codes (the app only says delivery is
 *    unavailable when no courier can serve the address)
 *  - any GUARANTEED delivery time (outlets publish `etaMinutes` /
 *    `pickupEtaMinutes` from their own config; the app shows that figure as an
 *    estimate and never promises it)
 *  - any promised refund turnaround beyond what Terms already says
 *  - phone / WhatsApp / support hours (no such values exist in app config)
 */
import type { FaqItem } from "@/features/support/models";
import { APP } from "@/core/constants/app";
import {
  CGST_RATE_PERCENT,
  GST_RATE_PERCENT,
  SGST_RATE_PERCENT,
} from "@/shared/pricing/gstDisclosure";

export const LOCAL_FAQS: FaqItem[] = [
  {
    id: "faq-pricing-gst",
    category: "Pricing",
    question: "Do the prices include GST?",
    // Source: terms § "Pricing, taxes and delivery" — same GST constants.
    answer:
      `No. Menu prices are in Indian Rupees and exclude GST. GST at ${GST_RATE_PERCENT}% ` +
      `(CGST ${CGST_RATE_PERCENT}% + SGST ${SGST_RATE_PERCENT}%) ` +
      "is added at checkout — including on the packaging fee — and shown on your bill before you pay.",
  },
  {
    id: "faq-charges-breakup",
    category: "Pricing",
    question: "What makes up my total?",
    // Source: legalContent.ts § terms/pricing — item total less coupon, plus
    // packaging and delivery fee is what you pay.
    answer:
      "Checkout shows the full breakup before you pay: your item total, less any coupon discount, " +
      `plus packaging and any delivery fee, plus GST at ${GST_RATE_PERCENT}% added at checkout (including on the ` +
      "packaging fee) — that is the amount you pay. The packaging charge is set by the outlet.",
  },
  {
    id: "faq-delivery-fee",
    category: "Delivery",
    question: "How is the delivery fee decided?",
    // Source: terms.tsx §2 — live courier quote for address and order.
    answer:
      "The delivery fee is a live price from our delivery partner for your address and that specific order, " +
      "and it is shown before you pay. If no delivery partner can serve your address, delivery is not " +
      "available for that order.",
  },
  {
    id: "faq-delivery-area",
    category: "Delivery",
    question: "Where do you deliver?",
    // Source: terms.tsx §2 — India only; no international shipping. Careful not
    // to invent areas: availability is decided per address by the courier.
    answer:
      "Burgonomics delivers within India only — there is no international shipping. Deliveries are handled " +
      "by a delivery partner, so availability depends on whether a partner can serve your address; the app " +
      "tells you at checkout if delivery is not available for it.",
  },
  {
    id: "faq-delivery-time",
    category: "Delivery",
    question: "How long will my order take?",
    // Source: StoreCard publishes etaMinutes / pickupEtaMinutes from the
    // outlet's own configuration (src/features/stores). The app presents that
    // number as an estimate — it is never a guaranteed promise.
    answer:
      "Outlets publish an estimated preparation and delivery time from their own settings, and the app shows " +
      "that figure as an estimate — not a guaranteed promise. Once your order is accepted you can follow its " +
      "live progress under Orders; if updates pause, the screen says it is showing the last known status.",
  },
  {
    id: "faq-track-order",
    category: "Orders",
    question: "How do I track my order?",
    // Source: orders.$orderId.track.tsx — live map + status steps, with an
    // honest "showing the last known status" state when updates pause.
    answer:
      "Open the order from Orders and tap to track it. You will see the order status as it updates; " +
      "for delivery orders, the courier's live location appears once a courier is assigned. If live " +
      "updates are interrupted, the screen says it is showing the last known status rather than " +
      "pretending it is current.",
  },
  {
    id: "faq-cancel",
    category: "Orders",
    question: "Can I cancel my order?",
    // Source: Terms §cancellation + the Refund & Cancellation Policy
    // (legalContent.ts), which restate the window the app and server both
    // enforce under the owner product decision of 18 Nov 2026: self-serve
    // cancel while the order is being prepared or earlier and before a rider
    // is assigned (no 60-second cutoff). Once a rider is assigned or the order
    // is ready, the screen offers the store's phone, a support ticket and
    // email; the server refuses self-serve cancellation once a rider is
    // assigned or the order is ready/picked up/out for delivery. An order whose
    // payment never completed keeps the Cancel order action on its Order
    // Details screen for as long as it stays unpaid (no refund involved).
    answer:
      "Yes — you can cancel it yourself from the order screen while the order is being prepared or earlier " +
      "and before a rider has been assigned to it, however long ago you placed it. No cancellation fee " +
      "applies inside that window, and for a paid order a refund request is queued and released once the store " +
      "confirms it. Once a rider has been assigned or the order is marked ready, the app stops offering the " +
      "Cancel button and gives you the store's phone number and Help & Support options (a support ticket and " +
      "email support) instead; the store then decides what can still be done. Our server refuses a customer " +
      "cancellation once a rider has been assigned, or once the order is ready, picked up or out for delivery. " +
      "An order whose payment never completed is different: its Order Details screen keeps offering Cancel " +
      "order while it stays unpaid, and cancelling it involves no refund because nothing was charged.",
  },
  {
    id: "faq-refund",
    category: "Payments",
    question: "When will I get a refund?",
    // Source: terms.tsx §3 — states 5-7 business days via Razorpay. Restated
    // exactly; nothing more specific is promised.
    answer:
      "If an order fails to deliver or arrives damaged or incorrect, a full or partial refund is released " +
      "after the store reviews the request and is returned to your original payment method through " +
      "Razorpay. Once released it usually reaches your account within 5–7 business days, depending on " +
      "your bank, as set out in our Terms.",
  },
  {
    id: "faq-payment-methods",
    category: "Payments",
    question: "How are online payments handled?",
    // Source: privacy.tsx — payments handled directly by Razorpay; the app does
    // not store card or bank credentials.
    answer:
      "Online payments are handled directly by Razorpay. Burgonomics does not store your card details, UPI " +
      "credentials, or bank account credentials.",
  },
  {
    id: "faq-raise-ticket",
    category: "Support",
    question: "How do I report a problem with an order?",
    // Source: this screen — CreateTicketForm posts to POST /tickets/create and
    // the ticket list below shows status; photos can be attached.
    answer:
      "Tap Raise support ticket on this page, pick the issue, and describe what happened. You can attach " +
      "photos of the order, and you can link the order it relates to. Your ticket then appears under Your " +
      "Active & Past Tickets on this page so you can follow its status.",
  },
  {
    id: "faq-photos",
    category: "Support",
    question: "Can I attach photos to a ticket?",
    // Source: CreateTicketForm — up to 3 images, 5 MB each.
    answer:
      "Yes. When raising a ticket you can attach up to 3 photos of the issue, at up to 5 MB each. Photos " +
      "help the store see exactly what went wrong.",
  },
  {
    id: "faq-delete-account",
    category: "Account",
    question: "How do I delete my account?",
    // Source: privacy.tsx Account Deletion section. Owner decision 2026-12-16:
    // no DPO is appointed and no dedicated privacy mailbox exists, so requests
    // route to the monitored support address (APP.grievanceEmail).
    answer:
      `You can request deletion from Profile → Settings → Delete Account, or by emailing ${APP.grievanceEmail}. ` +
      "Deletion is immediate, except for records we keep under our own retention policy — order " +
      "invoices are retained for 8 years and then anonymised. GST law separately requires records " +
      "to be kept for at least 6 years (72 months) from the due date for the annual return.",
  },
  {
    id: "faq-veg",
    category: "Food",
    question: "Is everything vegetarian?",
    // Source: terms.tsx §2b and APP.vegPromise ("100% Pure Veg").
    answer:
      "Yes — Burgonomics is 100% Pure Veg. Every item on the menu is vegetarian and carries the green veg " +
      "mark, and all food is prepared in our pure-veg kitchens.",
  },
];
