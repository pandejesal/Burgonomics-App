/**
 * Order Status Progression Engine (Client-side)
 * Decoupled from serverless function internals while maintaining 100% state machine parity.
 */

export type FulfillmentType = "delivery" | "takeaway" | "dinein";

export type KnownOrderStatusCode =
  | "PLACED"
  | "CONFIRMED"
  | "PREPARING"
  | "READY_FOR_PICKUP"
  | "OUT_FOR_DELIVERY"
  | "DELIVERED"
  | "PICKED_UP"
  | "READY_TO_SERVE"
  | "COMPLETED"
  | "CANCELLED"
  | "RIDER_CANCELLED"
  | "FAILED";

export type OrderStatusCode = KnownOrderStatusCode | (string & {});

export interface OrderStatusMeta {
  code: OrderStatusCode;
  label: string;
  kind: "upcoming" | "in_progress" | "completed" | "cancelled" | "failed" | "unknown";
  terminal: boolean;
}

export interface OrderTimelineStep {
  code: OrderStatusCode;
  title: string;
  description?: string;
  timestamp?: string;
  state: "completed" | "current" | "future";
}

export interface OrderState {
  id: string;
  fulfillment: FulfillmentType;
  status: OrderStatusMeta;
  placedAt: string;
  completedAt?: string;
  [key: string]: any;
}

export interface AdvanceOrderResult<T extends OrderState = OrderState> {
  order: T;
  advanced: boolean;
  timestamps: Record<string, string>;
}

export const STATUS_CATALOG: Record<string, Omit<OrderStatusMeta, "code">> = {
  PLACED: { label: "Order placed", kind: "upcoming", terminal: false },
  CONFIRMED: { label: "Order confirmed", kind: "upcoming", terminal: false },
  PREPARING: { label: "Preparing your order", kind: "in_progress", terminal: false },
  READY_FOR_PICKUP: { label: "Ready for pickup", kind: "in_progress", terminal: false },
  OUT_FOR_DELIVERY: { label: "Out for delivery", kind: "in_progress", terminal: false },
  DELIVERED: { label: "Delivered", kind: "completed", terminal: true },
  PICKED_UP: { label: "Picked up", kind: "completed", terminal: true },
  READY_TO_SERVE: { label: "Ready to serve", kind: "in_progress", terminal: false },
  COMPLETED: { label: "Completed", kind: "completed", terminal: true },
  CANCELLED: { label: "Cancelled", kind: "cancelled", terminal: true },
  // Server terminal sets emit both spellings; the US spelling previously fell
  // through to "Update in progress" and stayed in no bucket / kept polling.
  CANCELED: { label: "Cancelled", kind: "cancelled", terminal: true },
  REFUNDED: { label: "Refunded", kind: "cancelled", terminal: true },
  // Server dispatch webhook/worker sets this when a carrier cancels and the
  // order is parked for rebooking. Without a catalogue entry the tracker
  // showed a generic "Update in progress" with kind unknown; tell the truth
  // without claiming the order is cancelled or a rider is still coming.
  RIDER_CANCELLED: {
    label: "Courier cancelled - arranging another rider",
    kind: "in_progress",
    terminal: false,
  },
  // Timeline/code aliases used by the tracking surface.
  ORDER_PLACED: { label: "Order placed", kind: "upcoming", terminal: false },
  ACCEPTED: { label: "Order confirmed", kind: "upcoming", terminal: false },
  KITCHEN_PREPARING: { label: "Preparing your order", kind: "in_progress", terminal: false },
  FAILED: { label: "Failed", kind: "failed", terminal: true },
};

export function resolveStatus(code: OrderStatusCode): OrderStatusMeta {
  const normalizedKey = (code as string)?.toUpperCase();
  const known = STATUS_CATALOG[normalizedKey];
  if (known) return { code, ...known };
  return { code, label: "Update in progress", kind: "unknown", terminal: false };
}

/**
 * Canonical aliases for legacy/alternate wire codes. The server still emits
 * these spellings for the same lifecycle state, so every consumer (timeline
 * mapping, countdown stage, …) must resolve them through ONE map instead of
 * matching raw codes and drifting apart.
 */
export const STATUS_CODE_ALIASES: Record<string, KnownOrderStatusCode> = {
  ORDER_PLACED: "PLACED",
  ACCEPTED: "PLACED",
  // CONFIRMED is the state the server's payment-confirm and kitchen-accept
  // write; the first timeline recipe step (PLACED, "Order confirmed") is it.
  CONFIRMED: "PLACED",
  KITCHEN_PREPARING: "PREPARING",
};

/**
 * Upper-case/trim a status code and fold legacy aliases onto their canonical
 * code. Fulfillment-specific recipe remaps stay with the timeline builder.
 */
export function normalizeStatusCode(code: OrderStatusCode): OrderStatusCode {
  const upper = (typeof code === "string" ? code.trim().toUpperCase() : code) as OrderStatusCode;
  return STATUS_CODE_ALIASES[upper] ?? upper;
}

/**
 * Fold a wire status code onto the TIMELINE RECIPE step it renders as: the
 * canonical alias map first (CONFIRMED/ACCEPTED/ORDER_PLACED → PLACED,
 * KITCHEN_PREPARING → PREPARING), then the fulfillment-specific remaps (a
 * dine-in ticket that arrives as DELIVERED is the COMPLETED recipe step, a
 * delivery ticket marked COMPLETED is DELIVERED, …).
 *
 * ONE implementation shared by the tracking timeline, the progression
 * timestamps and any other consumer: the old private copies in
 * ordersService drifted from the engine builder (W29-R1).
 */
export function normalizeCodeForFulfillment(
  fulfillment: FulfillmentType,
  code: OrderStatusCode,
): OrderStatusCode {
  const upper = normalizeStatusCode(code);
  // A carrier cancel is a non-terminal rebook park: for a delivery timeline it
  // maps back to the "ready / waiting for delivery partner" step instead of
  // missing every recipe step (currentIdx -1 rendered all steps future).
  if (
    fulfillment === "delivery" &&
    (upper === "RIDER_CANCELLED" || upper === "NO_RIDERS_FOUND")
  ) {
    return "READY_FOR_PICKUP";
  }
  if (fulfillment === "dinein") {
    if (upper === "READY_FOR_PICKUP") return "READY_TO_SERVE";
    if (upper === "DELIVERED" || upper === "PICKED_UP") return "COMPLETED";
  }
  if (fulfillment === "takeaway") {
    if (upper === "READY_TO_SERVE") return "READY_FOR_PICKUP";
    if (upper === "DELIVERED" || upper === "COMPLETED") return "PICKED_UP";
  }
  if (fulfillment === "delivery") {
    if (upper === "READY_TO_SERVE") return "READY_FOR_PICKUP";
    if (upper === "PICKED_UP" || upper === "COMPLETED") return "DELIVERED";
  }
  return upper;
}

export const TIMELINE_RECIPES: Record<
  FulfillmentType,
  Array<{ code: OrderStatusCode; title: string; description?: string }>
> = {
  delivery: [
    { code: "PLACED", title: "Order confirmed", description: "We've received your order." },
    {
      code: "PREPARING",
      title: "Preparing",
      description: "Our chefs are cooking your order fresh.",
    },
    {
      code: "READY_FOR_PICKUP",
      title: "Ready for pickup",
      description: "Waiting for the delivery partner.",
    },
    {
      code: "OUT_FOR_DELIVERY",
      title: "Out for delivery",
      description: "On the way to your address.",
    },
    { code: "DELIVERED", title: "Delivered", description: "Enjoy your meal!" },
  ],
  takeaway: [
    { code: "PLACED", title: "Order confirmed", description: "We've received your order." },
    { code: "PREPARING", title: "Preparing", description: "Cooking your order fresh." },
    {
      code: "READY_FOR_PICKUP",
      title: "Ready for pickup",
      description: "Head to the counter with your pickup code.",
    },
    { code: "PICKED_UP", title: "Picked up", description: "Thanks for choosing Burgonomics." },
  ],
  dinein: [
    { code: "PLACED", title: "Order confirmed", description: "We've received your order." },
    { code: "PREPARING", title: "Preparing", description: "Your table is being served next." },
    {
      code: "READY_TO_SERVE",
      title: "Ready to serve",
      description: "Your order is on its way to the table.",
    },
    { code: "COMPLETED", title: "Completed", description: "Thanks for dining with us." },
  ],
};

export function nextStatusCode(
  fulfillment: FulfillmentType,
  current: OrderStatusCode,
): OrderStatusCode | null {
  const recipe = TIMELINE_RECIPES[fulfillment];
  if (!recipe) return null;
  // Fold aliases/fulfillment spellings exactly like buildTimeline does: a raw
  // CONFIRMED or KITCHEN_PREPARING misses the recipe and used to read as
  // "no next step" (or step 0), bypassing the one alias map.
  const normalized = normalizeCodeForFulfillment(fulfillment, current);
  const idx = recipe.findIndex((s) => s.code === normalized);
  if (idx < 0 || idx >= recipe.length - 1) return null;
  return recipe[idx + 1].code;
}

export function buildTimeline(
  fulfillment: FulfillmentType,
  currentCode: OrderStatusCode,
  timestamps: Partial<Record<OrderStatusCode, string>>,
): OrderTimelineStep[] {
  const recipe = TIMELINE_RECIPES[fulfillment] || [];
  // Wire codes are aliases and fulfillment-specific spellings of the same
  // recipe step (CONFIRMED → PLACED, dine-in DELIVERED → COMPLETED). Fold
  // before matching or the raw code misses and every step renders future.
  const normalizedCode = normalizeCodeForFulfillment(fulfillment, currentCode);
  const currentIdx = recipe.findIndex((s) => s.code === normalizedCode);
  return recipe.map((step, idx) => {
    const isCurrent = idx === currentIdx;
    const isCompleted = currentIdx >= 0 ? idx < currentIdx : false;
    return {
      code: step.code,
      title: step.title,
      description: step.description,
      timestamp: timestamps[step.code],
      state: isCompleted ? "completed" : isCurrent ? "current" : "future",
    };
  });
}

/**
 * Pure order status progression engine.
 * Given an order, an absolute timestamp or Date `now`, and existing timestamps map,
 * advances the order status deterministically according to fulfillment recipe steps.
 */
export function advanceOrder<T extends OrderState>(
  order: T,
  now: Date | number,
  existingTimestamps?: Record<string, string>,
  stepDurationSec: number = 30,
): AdvanceOrderResult<T> {
  const currentTimestamps: Record<string, string> = { ...(existingTimestamps || {}) };

  // Terminal states (completed, delivered, cancelled, failed) cannot advance
  if (order.status?.terminal) {
    return {
      order,
      advanced: false,
      timestamps: currentTimestamps,
    };
  }

  const recipe = TIMELINE_RECIPES[order.fulfillment];
  if (!recipe || recipe.length === 0) {
    return {
      order,
      advanced: false,
      timestamps: currentTimestamps,
    };
  }

  const nowMs = typeof now === "number" ? now : now.getTime();
  const placedAtMs = new Date(order.placedAt).getTime();
  if (Number.isNaN(placedAtMs)) {
    return {
      order,
      advanced: false,
      timestamps: currentTimestamps,
    };
  }

  const elapsedSec = Math.max(0, (nowMs - placedAtMs) / 1000);
  const stepsForward = Math.floor(elapsedSec / stepDurationSec);

  // A malformed/legacy order can reach here without a usable status meta;
  // read it defensively (no match → progress starts from the first recipe
  // step) BUT fold aliases first: KITCHEN_PREPARING is PREPARING and
  // CONFIRMED is PLACED, so a raw-code miss used to read index -1 and regress
  // an in-progress order to PLACED on the next tick.
  const currentCode = order.status?.code;
  const currentIdx = currentCode
    ? recipe.findIndex(
        (s) => s.code === normalizeCodeForFulfillment(order.fulfillment, currentCode),
      )
    : -1;
  const targetIdx = Math.min(
    recipe.length - 1,
    Math.max(currentIdx >= 0 ? currentIdx : 0, stepsForward),
  );

  if (targetIdx === currentIdx) {
    return {
      order,
      advanced: false,
      timestamps: currentTimestamps,
    };
  }

  for (let i = Math.max(0, currentIdx + 1); i <= targetIdx; i++) {
    const code = recipe[i].code;
    if (!currentTimestamps[code]) {
      currentTimestamps[code] = new Date(placedAtMs + i * stepDurationSec * 1000).toISOString();
    }
  }

  const newCode = recipe[targetIdx].code;
  const newStatus = resolveStatus(newCode);

  const updatedOrder: T = {
    ...order,
    status: newStatus,
    completedAt: newStatus.terminal ? currentTimestamps[newCode] : undefined,
  };

  return {
    order: updatedOrder,
    advanced: true,
    timestamps: currentTimestamps,
  };
}
