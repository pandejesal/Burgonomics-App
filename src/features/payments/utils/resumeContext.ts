/**
 * CUS-16 follow-up: the payment context for RESUMING an existing unpaid order.
 *
 * "Complete payment" opens `/payment?orderId=…` and by then the cart is
 * usually empty (the customer paid from history, or a reload dropped the local
 * cart). The payment attempt must therefore be priced from the ORDER DOCUMENT:
 * its outlet, fulfillment, lines, tip and total. Nothing here writes anything,
 * and nothing here invents a value the document does not carry.
 */
import type { Order, OrderAddressSnapshot, OrderStoreSnapshot } from "@/features/orders/models";
import type { Address } from "@/features/addresses/models";
import type { CartLine, CartTotals } from "@/features/cart/models";
import type { Store } from "@/features/stores/models/Store";
import type { CheckoutFeesState } from "@/features/checkout/state/checkoutFeesTypes";
import { isCheckoutFeesUsable } from "@/features/checkout/state/checkoutFeesTypes";
import type { Fulfillment } from "@/features/stores/models/Store";
import { addedGst, asPricingFulfillment, GST_RATE, toPaise } from "@/shared/pricing/pricingEngine";
import { round2 } from "@/core/utils/format";

export interface ResumePaymentContext {
  /** Outlet snapshot from the order document (display + storeId). */
  store: Store;
  /**
   * Server-written branch link from the order document itself (top-level
   * `branchId`), or `null` when the document carries none. Never taken from
   * a store snapshot or invented client-side.
   */
  branchId: string | null;
  fulfillment: Fulfillment;
  cart: { lines: CartLine[]; promo: Order["promo"] };
  totals: CartTotals;
  address: Address | null;
  tipAmount: number;
}

const ZERO_TOTALS: CartTotals = {
  subtotal: 0,
  itemDiscount: 0,
  promoDiscount: 0,
  taxes: 0,
  cgst: 0,
  sgst: 0,
  gstRate: GST_RATE,
  deliveryFee: 0,
  packingFee: 0,
  grandTotal: 0,
  currency: "INR",
};

function num(value: unknown, fallback = 0): number {
  // `Number(null)` and `Number("")` are 0. A stored null means "the document
  // does not carry this value", not "this value is zero", so it must take the
  // fallback instead of silently becoming a zero bill.
  if (value === null || value === undefined || value === "") return fallback;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** Optional stored amount: absent means the document does not carry it. */
function optNum(value: unknown): number | undefined {
  if (value === null || value === undefined || value === "") return undefined;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Order store snapshot → the `Store` model the screens read. Only fields the
 * document actually carries are filled; everything unknown stays explicitly
 * empty (no invented phone, hours, radius or open-state).
 */
export function storeFromOrderSnapshot(
  snapshot: OrderStoreSnapshot,
  fulfillment: Fulfillment,
): Store {
  return {
    id: snapshot.id,
    name: snapshot.name,
    address: snapshot.addressLine1 || snapshot.address,
    city: snapshot.city,
    area: snapshot.area,
    lat: num(snapshot.lat, Number.NaN),
    lng: num(snapshot.lng, Number.NaN),
    phone: snapshot.phone ?? "",
    imageUrl: null,
    hours: null,
    // Unknown, not "open": nothing in the order document proves otherwise.
    isOpen: undefined,
    isBusy: false,
    isRecentlyOpened: false,
    // The order was placed with exactly this mode, so that mode is supported.
    supports: {
      delivery: fulfillment === "delivery",
      takeaway: fulfillment === "takeaway",
      dineIn: fulfillment === "dinein",
    },
    etaMinutes: typeof snapshot.etaMinutes === "number" ? snapshot.etaMinutes : null,
    pickupEtaMinutes:
      typeof snapshot.pickupEtaMinutes === "number" ? snapshot.pickupEtaMinutes : null,
    // Online-acceptance is a live server fact (checkout-config), not something
    // an order snapshot can prove now.
    acceptsOnline: null,
  };
}

/** Order address snapshot → the `Address` model checkout renders. */
export function addressFromOrderSnapshot(
  snapshot: OrderAddressSnapshot | undefined,
): Address | null {
  if (!snapshot || typeof snapshot.line1 !== "string" || !snapshot.line1.trim()) return null;
  return {
    id: `order:${snapshot.line1}`,
    label: snapshot.label === "home" || snapshot.label === "work" ? snapshot.label : "other",
    customLabel:
      snapshot.label === "home" || snapshot.label === "work" ? undefined : snapshot.label,
    contactName: snapshot.contactName,
    contactPhone: snapshot.contactPhone,
    line1: snapshot.line1,
    line2: snapshot.line2,
    landmark: snapshot.landmark,
    city: snapshot.city,
    state: snapshot.state,
    pincode: snapshot.pincode,
    lat:
      typeof snapshot.lat === "number" && Number.isFinite(snapshot.lat) ? snapshot.lat : undefined,
    lng:
      typeof snapshot.lng === "number" && Number.isFinite(snapshot.lng) ? snapshot.lng : undefined,
    isDefault: false,
  };
}

/** The cart totals stored on the document (never recomputed from the cart). */
export function totalsFromOrder(order: Order): CartTotals {
  const t = order.totals;
  if (!t || typeof t !== "object") return { ...ZERO_TOTALS };
  const subtotal = num(t.subtotal);
  const itemDiscount = num(t.itemDiscount);
  const promoDiscount = num(t.promoDiscount);
  const deliveryFee = num(t.deliveryFee);
  const packingFee = num(t.packingFee);
  // The GST stamp the engine/server wrote. A document WITHOUT one is a legacy
  // order whose menu prices already contained GST — never re-stamped as added.
  const taxModel: CartTotals["taxModel"] =
    t.taxModel === "exclusive" ? "exclusive" : t.taxModel === "inclusive" ? "inclusive" : undefined;
  const foodGst = optNum(t.foodGst);
  const packagingGst = optNum(t.packagingGst);
  const storedTaxes = optNum(t.taxes);
  // `taxes` is the ADDED GST on an exclusive document and the GST INCLUDED in
  // the prices on a legacy one. Derive it from the components only when the
  // document carries them but not the aggregate.
  const taxes =
    storedTaxes !== undefined
      ? storedTaxes
      : foodGst !== undefined || packagingGst !== undefined
        ? round2((foodGst ?? 0) + (packagingGst ?? 0))
        : 0;
  const stored = num(t.grandTotal, Number.NaN);
  // A stored total that is present but NEGATIVE is unusable, not a payable
  // amount: `orderPayableAmount` rejects it and `classifyResumableOrder`
  // blocks the order (W30-R1 P3). Treat it exactly like an absent/non-finite
  // one and re-derive from the components instead of passing the negative
  // through or clamping it to a fabricated zero.
  // Exclusive totals ADD the GST on top; legacy inclusive totals already carry
  // it inside the pre-GST menu amount, so nothing is added there.
  const taxable = Math.max(0, subtotal - itemDiscount - promoDiscount);
  const derivedGrand =
    taxModel === "exclusive"
      ? taxable + packingFee + deliveryFee + (foodGst ?? 0) + (packagingGst ?? 0)
      : taxable + packingFee + deliveryFee;
  return {
    subtotal,
    itemDiscount,
    promoDiscount,
    taxes,
    foodGst,
    packagingGst,
    taxModel,
    cgst: num(t.cgst),
    sgst: num(t.sgst),
    gstRate: num(t.gstRate, GST_RATE),
    deliveryFee,
    packingFee,
    // R2: the shape of the total, so a document missing `grandTotal` still
    // produces the same arithmetic instead of a silent zero. A negative stored
    // value takes this same derivation (never a negative payable bill).
    grandTotal: Number.isFinite(stored) && stored >= 0 ? stored : Math.max(0, round2(derivedGrand)),
    currency: "INR",
    // Pass-through aliases some documents carry instead of the canonical keys.
    ...(optNum(t.deliveryCharge) !== undefined ? { deliveryCharge: optNum(t.deliveryCharge) } : {}),
    ...(optNum(t.discount) !== undefined ? { discount: optNum(t.discount) } : {}),
    ...(optNum(t.packagingCharge) !== undefined
      ? { packagingCharge: optNum(t.packagingCharge) }
      : {}),
    ...(optNum(t.tax) !== undefined ? { tax: optNum(t.tax) } : {}),
  };
}

/**
 * Everything the payment screen needs to bill the ORDER instead of the cart.
 * `null` when the document does not name an outlet it can price against.
 */
export function resumeContextFromOrder(order: Order | null): ResumePaymentContext | null {
  if (!order) return null;
  // A document with no readable totals cannot be billed. Returning a context
  // with a fabricated ₹0.00 bill let the screen request a zero-amount gateway
  // order; fail closed instead (classifyResumableOrder marks it unpayable).
  if (!order.totals || typeof order.totals !== "object") return null;
  const fulfillment: Fulfillment =
    order.fulfillment === "takeaway" || order.fulfillment === "dinein"
      ? order.fulfillment
      : "delivery";
  const storeSnapshot = order.store;
  if (!storeSnapshot || typeof storeSnapshot.id !== "string" || !storeSnapshot.id) return null;
  return {
    store: storeFromOrderSnapshot(storeSnapshot, fulfillment),
    branchId:
      typeof order.branchId === "string" && order.branchId.trim().length > 0
        ? order.branchId.trim()
        : null,
    fulfillment,
    cart: {
      lines: Array.isArray(order.items) ? order.items : [],
      promo: order.promo ?? null,
    },
    totals: totalsFromOrder(order),
    address: addressFromOrderSnapshot(order.deliveryAddress ?? order.address),
    tipAmount:
      typeof order.tipAmount === "number" && Number.isFinite(order.tipAmount) ? order.tipAmount : 0,
  };
}

/**
 * Whether a resumed document's GST is ADDED on top of the menu prices
 * (`exclusive`) or already INCLUDED in them (legacy, no taxModel).
 *
 * The stored stamp decides — never the presence of a GST row: a document whose
 * server pricing carries `taxModel: "exclusive"` is exclusive even when its
 * breakdown rows are withheld, and a pre-switch document stays inclusive even
 * when its informational GST row is visible.
 */
export function resumedOrderGstIsExclusive(order: Order | null, totals: CartTotals): boolean {
  if (totals.taxModel === "exclusive") return true;
  if (totals.taxModel === "inclusive") return false;
  const pricing = (order as unknown as Record<string, any> | null)?.pricing as
    Record<string, any> | undefined;
  if (pricing?.taxModel === "exclusive") return true;
  if (pricing?.taxModel === "inclusive") return false;
  // No stamp anywhere: legacy orders were priced GST-inclusive.
  return false;
}

/**
 * What to DISPLAY as this order's bill. The stored document is the base; when
 * the server has just re-quoted the delivery/packaging fee for this order, the
 * re-quoted figure is the one the server will charge, so it replaces the
 * stored one (the customer sees the price that will actually be taken, and the
 * existing acceptance dialog covers any remaining difference).
 *
 * Only the FEES move. Everything else on the stored bill — discounts, the
 * legacy loyalty deduction, rounding — stays exactly as the server recorded
 * it, so the resumed amount is `stored grandTotal + fee delta`.
 */
export function resumeDisplayTotals(
  totals: CartTotals,
  fees: CheckoutFeesState,
  fulfillment: Fulfillment,
  now: number = Date.now(),
): CartTotals {
  // A quote may only re-price the order type it was issued for: a delivery
  // fare must never move a takeaway/dine-in bill (and vice versa).
  if (!isCheckoutFeesUsable(fees, now) || fees.status !== "ready") return totals;
  const orderType = asPricingFulfillment(fulfillment);
  if (asPricingFulfillment(fees.orderType) !== orderType) return totals;
  const packaging = Number.isFinite(fees.packagingFee) ? Math.max(0, fees.packagingFee) : 0;
  const quotedDelivery = Number.isFinite(fees.deliveryFee) ? Math.max(0, fees.deliveryFee) : 0;
  // Delivery is untaxed and waived once the gross food subtotal met the outlet
  // threshold — the quote records that decision, so honour it instead of
  // resurrecting a courier fare the customer does not owe.
  const delivery =
    orderType === "delivery" ? (fees.freeDeliveryApplied === true ? 0 : quotedDelivery) : 0;

  const storedPackaging = num(totals.packingFee);
  const storedDelivery = num(totals.deliveryFee);
  // No `taxModel` means a legacy document whose prices already included GST:
  // only the fee change moves the total, and the informational GST is untouched.
  const exclusive = totals.taxModel === "exclusive";
  const gstRate =
    typeof totals.gstRate === "number" && totals.gstRate > 0 ? totals.gstRate : GST_RATE;
  const storedPackagingGst = exclusive
    ? typeof totals.packagingGst === "number" && Number.isFinite(totals.packagingGst)
      ? totals.packagingGst
      : addedGst(storedPackaging, gstRate)
    : 0;
  const nextPackagingGst = exclusive ? addedGst(packaging, gstRate) : 0;

  const feeDeltaPaise = toPaise(packaging) - toPaise(storedPackaging);
  const deliveryDeltaPaise = toPaise(delivery) - toPaise(storedDelivery);
  const packagingGstDeltaPaise = toPaise(nextPackagingGst) - toPaise(storedPackagingGst);
  const grandTotalPaise = Math.max(
    0,
    toPaise(num(totals.grandTotal)) + feeDeltaPaise + deliveryDeltaPaise + packagingGstDeltaPaise,
  );

  const taxesPaise = exclusive
    ? Math.max(0, toPaise(num(totals.taxes)) + packagingGstDeltaPaise)
    : toPaise(num(totals.taxes));
  const cgstPaise = Math.round(taxesPaise / 2);

  return {
    ...totals,
    packingFee: packaging,
    deliveryFee: delivery,
    // The GST row must move with the fee it was charged on: `taxes` on an
    // exclusive document is foodGst + packagingGst, so a re-quoted packaging
    // fee changes `taxes` by exactly its packaging GST delta.
    taxes: taxesPaise / 100,
    ...(exclusive ? { packagingGst: nextPackagingGst } : {}),
    cgst: cgstPaise / 100,
    sgst: (taxesPaise - cgstPaise) / 100,
    grandTotal: grandTotalPaise / 100,
  };
}
