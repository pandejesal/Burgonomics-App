/**
 * Receipt money — the customer's downloaded receipt makes a money claim ONLY
 * when the SERVER'S own receipt-evidence stamp backs it.
 *
 * `receiptEvidence = {kind, paise, stampedAtMs, by:"server"}` is written by the
 * capture, cash-collection and counter-UPI paths in the same transaction as the
 * money field. A legacy order without that stamp renders a neutral "Order
 * Total": it never says Paid or Collected, whatever its display totals or paid
 * flag say. Counter-UPI is paid at the till at order entry — never a gateway
 * capture and never a cash hand-over — and a zero-total sale can be paid there.
 *
 * The server REPRICES at intent time (stamps `pricing`, never overwrites
 * `totals`) and the gateway charges `capturedAmountPaise` with NO tip, so a
 * stale client total, a tipped cart or a mismatched breakdown can never drive
 * the figure the receipt prints.
 */
import { round2 } from "@/core/utils/format";
import { addedGst, includedGst } from "@/shared/pricing/pricingEngine";
import { GST_INCLUDED_LABEL, GST_RATE_LABEL } from "@/shared/pricing/gstDisclosure";
import type { Order } from "../models";
import { cancelledOrFailedKind } from "./paymentState";

export type ReceiptMoneySource =
  "capture" | "cash_collected" | "counter_upi" | "cash_due" | "cancelled" | "unverified" | "legacy";

export interface ReceiptRow {
  label: string;
  /** Signed rupees; negative values are discounts. */
  amount: number;
  /**
   * Legacy inclusive GST is informational and never added. Exclusive GST
   * (`taxModel: "exclusive"`) is a real added charge, so it stays additive.
   */
  informational?: boolean;
}

export interface VerifiedItemPrice {
  unitPaise: number;
  quantity: number;
  linePaise: number;
}

export interface ReceiptMoney {
  source: ReceiptMoneySource;
  totalLabel: string;
  /** null withholds the figure entirely (cancelled / refresh failed). */
  total: number | null;
  rows: ReceiptRow[];
  /** Empty means hide BOTH price columns — no trusted, reconciled line prices. */
  itemPrices: VerifiedItemPrice[];
}

interface ServerEvidence {
  kind: "capture" | "cash" | "counter_upi";
  paise: number;
  stampedAtMs: number;
  by: "server";
}

const rupees = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? round2(value) : 0;
const toPaise = (value: number): number => Math.round(value * 100);

const integerPaise = (value: unknown, allowZero: boolean): number | null =>
  typeof value === "number" && Number.isInteger(value) && (allowZero ? value >= 0 : value > 0)
    ? value
    : null;

/**
 * The GST model stamped on the order document.
 *
 * `"exclusive"` = GST was ADDED at checkout (menu prices exclude it); anything
 * else — including a server-priced document with no stamp at all — is a legacy
 * order whose prices already carried GST. Decided from the STAMP, never from
 * whether a breakdown row happens to be present (rows can be withheld when they
 * do not reconcile).
 */
export function orderTaxModel(order: Pick<Order, "totals">): "exclusive" | "inclusive" {
  const raw = order as unknown as Record<string, any>;
  const pricing = (raw?.pricing ?? {}) as Record<string, any>;
  const totalsModel = order.totals?.taxModel;
  if (totalsModel === "exclusive" || pricing?.taxModel === "exclusive") return "exclusive";
  if (totalsModel === "inclusive" || pricing?.taxModel === "inclusive") return "inclusive";
  if (typeof order.totals?.foodGst === "number" || typeof pricing?.foodGst === "number") {
    return "exclusive";
  }
  return "inclusive";
}

/** Only a server-written stamp can corroborate a Paid/Collected claim. */
function serverEvidence(order: Order): ServerEvidence | null {
  const e = (order as unknown as Record<string, any>)?.receiptEvidence;
  if (!e || typeof e !== "object" || Array.isArray(e)) return null;
  if (e.by !== "server") return null;
  if (e.kind !== "capture" && e.kind !== "cash" && e.kind !== "counter_upi") return null;
  // A zero-total walk-in can legitimately be paid at the counter; a zero-value
  // gateway capture or cash hand-over still proves nothing.
  if (integerPaise(e.paise, e.kind === "counter_upi") === null) return null;
  if (typeof e.stampedAtMs !== "number" || !Number.isFinite(e.stampedAtMs) || e.stampedAtMs <= 0)
    return null;
  return e as ServerEvidence;
}

/** Additive rows from the server's own pricing breakdown. */
function serverRows(pricing: Record<string, any>, couponCode: string): ReceiptRow[] {
  const rows: ReceiptRow[] = [];
  rows.push({ label: "Subtotal", amount: rupees(pricing.foodSubtotal ?? pricing.subtotal) });
  const discount = rupees(pricing.discount);
  if (discount > 0) {
    rows.push({
      label: `Coupon discount${couponCode ? ` (${couponCode})` : ""}`,
      amount: -discount,
    });
  }
  const loyaltyDiscount = rupees(pricing.loyaltyDiscount);
  if (loyaltyDiscount > 0) rows.push({ label: "Loyalty discount", amount: -loyaltyDiscount });
  const packaging = rupees(pricing.packagingFee);
  if (packaging > 0) rows.push({ label: "Packaging Fee", amount: packaging });
  const delivery = rupees(pricing.deliveryFee);
  if (delivery > 0) rows.push({ label: "Delivery Fee", amount: delivery });
  // Exclusive orders (menu prices exclude GST) carry GST as an ADDED charge —
  // the row sum must reconcile to `grandTotal`. Orders stamped before the
  // switch have no `taxModel`; their GST was inside the prices, so it stays
  // an informational row that never joins the sum.
  const gstTotal =
    typeof pricing.gst === "number" && Number.isFinite(pricing.gst)
      ? pricing.gst
      : round2(rupees(pricing.foodGst) + rupees(pricing.packagingGst));
  if (pricing.taxModel === "exclusive") {
    rows.push({ label: GST_RATE_LABEL, amount: rupees(gstTotal) });
  } else {
    rows.push({ label: GST_INCLUDED_LABEL, amount: rupees(gstTotal), informational: true });
  }
  return rows;
}

const additiveRowPaise = (rows: ReceiptRow[]): number =>
  rows.reduce((sum, row) => sum + (row.informational ? 0 : toPaise(row.amount)), 0);

function serverBreakdown(order: Order): {
  pricing: Record<string, any>;
  total: number;
  couponCode: string;
} | null {
  const raw = order as unknown as Record<string, any>;
  const pricing = raw?.pricing;
  if (!pricing || typeof pricing !== "object" || Array.isArray(pricing)) return null;
  const total = pricing.grandTotal;
  if (typeof total !== "number" || !Number.isFinite(total) || total < 0) return null;
  const couponCode =
    typeof raw.couponCode === "string" && raw.couponCode
      ? raw.couponCode
      : typeof order.promo?.code === "string"
        ? order.promo.code
        : "";
  return { pricing, total: round2(total), couponCode };
}

/**
 * Line prices are printed only when EVERY line has a usable unit price, a
 * positive INTEGER quantity, and the integer-paise line sum equals the
 * server food subtotal exactly. Prices are rendered from paise, never from
 * float multiplication (₹1.004 × 2 is ₹2.00, not ₹2.01).
 */
function verifiedItemPrices(order: Order, foodPaise: number | null): VerifiedItemPrice[] {
  const items = Array.isArray(order.items) ? order.items : [];
  if (items.length === 0 || foodPaise === null) return [];
  const prices: VerifiedItemPrice[] = [];
  let sumPaise = 0;
  for (const item of items) {
    if (typeof item.unitPrice !== "number" || !Number.isFinite(item.unitPrice)) return [];
    const qty = item.quantity;
    if (typeof qty !== "number" || !Number.isInteger(qty) || qty <= 0) return [];
    const unitPaise = toPaise(item.unitPrice);
    if (!Number.isInteger(unitPaise) || unitPaise < 0) return [];
    const linePaise = unitPaise * qty;
    prices.push({ unitPaise, quantity: qty, linePaise });
    sumPaise += linePaise;
  }
  return sumPaise === foodPaise ? prices : [];
}

function isCancelled(order: Order): boolean {
  const raw = order as unknown as Record<string, any>;
  // Every wire shape `paymentState` reads: typed meta, the legacy flat
  // string, and the one-L `CANCELED` alias — an exact-code read here left
  // those printing an "Order Total" for a cancelled order.
  return (
    cancelledOrFailedKind(order) === "cancelled" || raw?.cancellationStatus === "CANCELLED"
    // `cancelledAt` alone is NOT order cancellation: rider-booking cancels
    // write it on live, rebookable orders, which must still print their total.
  );
}

/** Neutral fallback: a display total is not proof of payment. */
function legacyReceiptMoney(order: Order): ReceiptMoney {
  const raw = order as unknown as Record<string, any>;
  // A total may be printed ONLY from a real non-negative rupee number. A
  // missing / null / NaN / Infinity / string / negative grandTotal used to
  // coerce to 0 and reconcile into a fabricated "Order Total ₹0.00", which
  // contradicted every other surface's "Total unavailable". The server's own
  // `pricing` stamp is the only other honest source (the server reprices at
  // intent time and never overwrites `totals`); with neither, withhold it.
  const rawGrandTotal = order.totals?.grandTotal;
  const grandTotal =
    typeof rawGrandTotal === "number" && Number.isFinite(rawGrandTotal) && rawGrandTotal >= 0
      ? rawGrandTotal
      : serverBreakdown(order)?.total;
  if (grandTotal === undefined) {
    return {
      source: "legacy",
      totalLabel: "Total unavailable",
      total: null,
      rows: [],
      itemPrices: [],
    };
  }
  // Same class of corruption one level down: a string/NaN fee or discount must
  // not poison the arithmetic (absence still means zero for discounts/fees).
  const finiteRupees = (value: unknown): number =>
    typeof value === "number" && Number.isFinite(value) ? value : 0;
  const itemDiscount = finiteRupees(order.totals?.itemDiscount);
  const promoDiscount =
    finiteRupees(order.totals?.promoDiscount) || finiteRupees(order.promo?.discount);
  const couponCode =
    (typeof raw.couponCode === "string" ? raw.couponCode : "") || order.promo?.code || "";
  const packing = finiteRupees(order.totals?.packingFee);
  const delivery = finiteRupees(order.totals?.deliveryFee);
  // Exclusive orders (GST added on top) are identified by the stamp the
  // engine/server wrote; anything without it is a legacy inclusive order.
  const rawPricing = (raw?.pricing ?? {}) as Record<string, any>;
  const exclusive = orderTaxModel(order) === "exclusive";
  const rawSubtotal = order.totals?.subtotal;
  const rawTaxes = order.totals?.taxes;
  const subtotal =
    typeof rawSubtotal === "number" && Number.isFinite(rawSubtotal) && rawSubtotal >= 0
      ? rawSubtotal
      : round2(
          grandTotal +
            itemDiscount +
            promoDiscount -
            packing -
            delivery -
            (exclusive
              ? typeof rawTaxes === "number" && Number.isFinite(rawTaxes)
                ? rawTaxes
                : 0
              : 0),
        );
  // Owner decision 2026-11-25 (#1): the delivery tip is hidden at launch and is
  // part of NO billed figure. A legacy order that stored one still prints only
  // what was actually charged: the server total as recorded, no tip row and no
  // tip added on top.
  const netFood = round2(Math.max(0, subtotal - itemDiscount - promoDiscount));
  const taxes =
    typeof rawTaxes === "number" && Number.isFinite(rawTaxes)
      ? rawTaxes
      : exclusive
        ? round2(addedGst(netFood) + addedGst(packing))
        : includedGst(netFood);

  const rows: ReceiptRow[] = [{ label: "Subtotal", amount: subtotal }];
  if (itemDiscount > 0) rows.push({ label: "Item discount", amount: -itemDiscount });
  if (promoDiscount > 0) {
    rows.push({
      label: `Coupon discount${couponCode ? ` (${couponCode})` : ""}`,
      amount: -promoDiscount,
    });
  }
  if (packing > 0) rows.push({ label: "Packaging Fee", amount: packing });
  if (delivery > 0) rows.push({ label: "Delivery Fee", amount: delivery });
  if (exclusive) {
    rows.push({ label: GST_RATE_LABEL, amount: taxes });
  } else {
    rows.push({ label: GST_INCLUDED_LABEL, amount: taxes, informational: true });
  }

  const total = round2(grandTotal);
  // Item prices are only safe when the WHOLE legacy bill reconciles. A stale
  // subtotal that disagrees with the total must hide both price columns too.
  const reconciled = additiveRowPaise(rows) === toPaise(total);
  return {
    source: "legacy",
    totalLabel: "Order Total",
    total,
    rows: reconciled ? rows : [],
    itemPrices: reconciled ? verifiedItemPrices(order, toPaise(subtotal)) : [],
  };
}

/** Resolve the honest bottom line and reconciling rows for one order. */
export function resolveReceiptMoney(order: Order): ReceiptMoney {
  const raw = order as unknown as Record<string, any>;
  const payment = (raw?.payment ?? {}) as Record<string, any>;
  const isCash = raw?.paymentChannel === "cash" || payment.method === "cod";
  const evidence = serverEvidence(order);

  // Webhooks also write the capture top-level; the server-stamp match below
  // still gates any Paid claim, so accepting that shape cannot forge one.
  const captured =
    integerPaise(payment.capturedAmountPaise, false) ??
    integerPaise(raw?.["payment.capturedAmountPaise"], false) ??
    integerPaise(raw?.capturedAmountPaise, false);
  const collected = integerPaise(raw?.cashCollectedPaise ?? payment.cashCollectedPaise, false);
  const counterUpiCollected = integerPaise(
    raw?.counterUpiCollectedPaise ?? payment.counterUpiCollectedPaise,
    true,
  );
  const due = integerPaise(raw?.cashDuePaise ?? payment.cashDuePaise, true);

  if (isCancelled(order) && collected === null) {
    return {
      source: "cancelled",
      totalLabel: "Order Cancelled",
      total: null,
      rows: [],
      itemPrices: [],
    };
  }

  // A PAID / COLLECTED claim needs a matching SERVER stamp. No stamp, no claim.
  const provenCapture =
    evidence?.kind === "capture" && captured !== null && evidence.paise === captured
      ? evidence.paise
      : null;
  const provenCollection =
    evidence?.kind === "cash" && collected !== null && evidence.paise === collected
      ? evidence.paise
      : null;
  // Counter UPI is collected at the till, not by the gateway or the cash
  // hand-over: its own server-written amount must match the stamp, including
  // the legitimate zero-total sale.
  const provenCounterUpi =
    evidence?.kind === "counter_upi" &&
    counterUpiCollected !== null &&
    evidence.paise === counterUpiCollected
      ? evidence.paise
      : null;

  if (provenCapture !== null || provenCollection !== null || provenCounterUpi !== null) {
    const verified = provenCapture ?? provenCollection ?? provenCounterUpi!;
    const total = round2(verified / 100);
    const breakdown = serverBreakdown(order);
    let rows: ReceiptRow[] = [];
    let itemPrices: VerifiedItemPrice[] = [];

    if (breakdown && toPaise(breakdown.total) === verified) {
      const candidate = serverRows(breakdown.pricing, breakdown.couponCode);
      if (additiveRowPaise(candidate) === verified) {
        rows = candidate;
        itemPrices = verifiedItemPrices(
          order,
          toPaise(breakdown.pricing.foodSubtotal ?? breakdown.pricing.subtotal),
        );
      }
    }

    return {
      source:
        provenCounterUpi !== null
          ? "counter_upi"
          : provenCollection !== null
            ? "cash_collected"
            : "capture",
      totalLabel:
        provenCounterUpi !== null
          ? "Paid at counter (UPI)"
          : provenCollection !== null
            ? "Amount Collected"
            : "Total Amount Paid",
      total,
      rows,
      itemPrices,
    };
  }

  // Uncollected cash still has a due amount (not a payment claim).
  if (isCash && collected === null && due !== null) {
    const total = round2(due / 100);
    const breakdown = serverBreakdown(order);
    let rows: ReceiptRow[] = [];
    let itemPrices: VerifiedItemPrice[] = [];
    if (breakdown && toPaise(breakdown.total) === due) {
      const candidate = serverRows(breakdown.pricing, breakdown.couponCode);
      if (additiveRowPaise(candidate) === due) {
        rows = candidate;
        itemPrices = verifiedItemPrices(
          order,
          toPaise(breakdown.pricing.foodSubtotal ?? breakdown.pricing.subtotal),
        );
      }
    }
    return { source: "cash_due", totalLabel: "Amount Due", total, rows, itemPrices };
  }

  return legacyReceiptMoney(order);
}
