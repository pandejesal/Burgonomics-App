/**
 * One customer-facing sentence for the GST-exclusive price model.
 *
 * Owner decision (2026-12-16): menu prices are GST-exclusive and 5% is added at
 * checkout. Every menu surface that shows a price must qualify it with this
 * line so a listed ₹X is never mistaken for the final payable. Keep it
 * single-sourced here — never retype it on a screen.
 */
import { GST_RATE } from "./pricingEngine";

export const GST_EXCLUSIVE_PRICE_NOTE = `Prices exclude GST — ${Math.round(
  GST_RATE * 100,
)}% is added at checkout`;
