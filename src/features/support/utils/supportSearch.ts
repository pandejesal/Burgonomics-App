/**
 * Support route search validation. `ticketId` is a push/inbox deep link into
 * the ticket accordion; the id alphabet is enforced because it becomes a URL
 * query value (same rule the push router applies).
 */
export const SAFE_SUPPORT_TICKET_ID = /^[\w-]{1,64}$/;

export interface SupportSearch {
  topic?: string;
  paymentId?: string;
  orderId?: string;
  message?: string;
  ticketId?: string;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function validateSupportSearch(search: Record<string, unknown>): SupportSearch {
  const ticketId =
    typeof search.ticketId === "string" && SAFE_SUPPORT_TICKET_ID.test(search.ticketId)
      ? search.ticketId
      : undefined;
  return {
    topic: optionalString(search.topic),
    paymentId: optionalString(search.paymentId),
    // Order-context deep link (MT-08): the tracking page routes customers here
    // with the order id so the ticket can be traced without retyping it.
    orderId: optionalString(search.orderId),
    message: optionalString(search.message),
    ticketId,
  };
}

/**
 * Cap for the payment-failure `message` deep-link. Ticket descriptions are
 * bounded free text elsewhere; a URL query value is untrusted input, so it is
 * clamped to the same order of magnitude before it is ever prefilled.
 */
export const SUPPORT_MESSAGE_MAX_LENGTH = 500;

/**
 * Plain-text form of the `message` search param: control characters (NUL, ESC,
 * raw newlines) collapsed to spaces, whitespace collapsed, trimmed, capped.
 * React renders the result as text, so markup is never interpreted — this
 * function only removes characters that would corrupt the ticket body.
 */
export function sanitizeSupportMessage(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  // `\p{Cc}` (Unicode "control") covers NUL, ESC, DEL and the C1 block without
  // spelling literal control characters into a regex (eslint no-control-regex).
  const plain = value
    .replace(/[\p{Cc}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!plain) return undefined;
  return plain.slice(0, SUPPORT_MESSAGE_MAX_LENGTH);
}

/** Opening sentence for a payment deep link that carried no gateway payment id. */
export const PAYMENT_TICKET_NO_ID_PREFIX =
  "Something went wrong while I was paying and my order was not created. Please check its real status before treating it as successful.";

/**
 * Ticket description for a payment-failure deep link (`/support?topic=payment`).
 *
 * W7-R1-F7: `payment.tsx` has always sent `message` (the failure the customer
 * saw), but the route never consumed it. The description is plain text — the
 * payment id is the reference support needs, and the reported failure is what
 * went wrong — and every part is bounded/escaped before it reaches the form.
 */
export function buildPaymentTicketDescription(search: SupportSearch): string | undefined {
  if (search.topic !== "payment") return undefined;
  const paymentId =
    typeof search.paymentId === "string" ? search.paymentId.trim().slice(0, 128) : "";
  const reported = sanitizeSupportMessage(search.message);
  const parts: string[] = [];
  if (paymentId) {
    parts.push(
      `I need help with payment ${paymentId}. My order was not created. Note: the app may not have confirmed this payment — please check its real status before treating it as successful, and create the order or refund me accordingly.`,
    );
  } else {
    parts.push(PAYMENT_TICKET_NO_ID_PREFIX);
  }
  if (reported) parts.push(`What went wrong: ${reported}`);
  // A bare `?topic=payment` with neither a reference nor a message carries
  // nothing to trace, so it must not prefill invented text.
  if (!paymentId && !reported) return undefined;
  return parts.join("\n\n");
}
