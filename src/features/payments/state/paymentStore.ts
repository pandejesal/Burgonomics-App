/**
 * paymentStore — transient UI state for the payment screen.
 *
 * Intentionally NOT persisted: payment attempts are single-session,
 * and re-hydrating a partially-completed order would confuse users.
 * Cart, store, fulfillment, address, and checkout notes are persisted
 * by their own stores and survive the auth round-trip.
 */
import { create } from "zustand";
import { onAuthUidChange } from "@/features/auth/utils/scopedPersistence";
import type {
  PaymentFailure,
  PaymentMethod,
  PaymentOrder,
  PaymentStatus,
  PaymentVerification,
} from "@/features/payments/models";

interface PaymentState {
  status: PaymentStatus;
  method: PaymentMethod;
  order: PaymentOrder | null;
  verification: PaymentVerification | null;
  failure: PaymentFailure | null;
  /**
   * Internal Firestore order id created BEFORE the gateway opened
   * (PAYMENTS_CONTRACT_SPEC §3). Held so a retry re-creates the SAME order
   * doc and a failed verification can mark it `paymentStatus: "failed"`.
   */
  internalOrderId: string | null;
  gatewayOrderId: string | null;
  reconciliationPending: boolean;
  reconciliationReason: string | null;
  /** Hash of the basket the guarded payment was taken for. */
  reconciliationBasketHash: string | null;
  /** Order already finalized for that basket, when known. */
  finalizedOrderId: string | null;

  setStatus: (s: PaymentStatus) => void;
  setMethod: (m: PaymentMethod) => void;
  setOrder: (o: PaymentOrder | null) => void;
  setVerification: (v: PaymentVerification | null) => void;
  setFailure: (f: PaymentFailure | null) => void;
  setInternalOrderId: (id: string | null) => void;
  setGatewayOrderId: (id: string | null) => void;
  setReconciliation: (
    pending: boolean,
    reason: string | null,
    internalId?: string | null,
    gatewayId?: string | null,
    basketHash?: string | null,
    finalizedOrderId?: string | null,
  ) => void;
  clearReconciliation: () => void;
  reset: () => void;
}

const initial = {
  status: "idle" as PaymentStatus,
  method: "online" as PaymentMethod,
  order: null,
  verification: null,
  failure: null,
  internalOrderId: null,
  gatewayOrderId: null,
  reconciliationPending: false,
  reconciliationReason: null,
  reconciliationBasketHash: null,
  finalizedOrderId: null,
};

export const usePaymentStore = create<PaymentState>()((set) => ({
  ...initial,
  setStatus: (s) => set({ status: s }),
  setMethod: (m) => set({ method: m }),
  setOrder: (o) => set({ order: o }),
  setVerification: (v) => set({ verification: v }),
  setFailure: (f) => set({ failure: f }),
  setInternalOrderId: (id) => set({ internalOrderId: id }),
  setGatewayOrderId: (id) => set({ gatewayOrderId: id }),
  setReconciliation: (pending, reason, internalId, gatewayId, basketHash, finalizedOrderId) =>
    set((state) => ({
      reconciliationPending: pending,
      reconciliationReason: pending ? reason : null,
      reconciliationBasketHash: pending
        ? (basketHash ?? state.reconciliationBasketHash)
        : state.reconciliationBasketHash,
      finalizedOrderId: pending
        ? (finalizedOrderId ?? state.finalizedOrderId)
        : state.finalizedOrderId,
      internalOrderId: pending ? (internalId ?? state.internalOrderId) : state.internalOrderId,
      gatewayOrderId: pending ? (gatewayId ?? state.gatewayOrderId) : state.gatewayOrderId,
    })),
  // Nulls the ids as well: this is the single place that must not leave a
  // previous account's internal/gateway reference behind (account isolation).
  clearReconciliation: () =>
    set({
      reconciliationPending: false,
      reconciliationReason: null,
      reconciliationBasketHash: null,
      finalizedOrderId: null,
      internalOrderId: null,
      gatewayOrderId: null,
    }),
  reset: () => set(initial),
}));

export interface PaymentReconciliationRecord {
  internalOrderId: string | null;
  gatewayOrderId: string | null;
  reason: string;
  /**
   * Hash of the basket this payment was taken for. Scopes the guard: a
   * finalized order must not block a genuinely different (new) basket, and
   * must keep blocking the SAME basket still sitting in the cart.
   */
  basketHash?: string | null;
  /** Finalized paid order id, set once the server order exists. */
  finalizedOrderId?: string | null;
  /**
   * Gateway payment id when the attempt carried one (gateway return or
   * uncertain failure). Support/recovery reference only; never a secret.
   */
  paymentId?: string | null;
  createdAt: number;
}

/** Minimal structural line shape — no cart-store import (keeps this DOM-free). */
export interface BasketHashLine {
  productId?: unknown;
  storeId?: unknown;
  quantity?: unknown;
  unitPrice?: unknown;
  price?: unknown;
  notes?: unknown;
  customizations?: unknown;
  modifiers?: unknown;
}

function fnvHash(value: string): string {
  let h = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

function customizationKey(value: unknown): string {
  if (!value || typeof value !== "object") return String(value ?? "");
  const record = value as Record<string, unknown>;
  const ids = ["customizationId", "customization_id", "id", "groupId", "optionId"]
    .map((key) => record[key])
    .filter((v) => typeof v === "string" || typeof v === "number")
    .map(String);
  return ids.length ? ids.join(":") : fnvHash(JSON.stringify(record));
}

/**
 * Deterministic identity of a basket: lines (product, qty, price, notes,
 * customizations, modifiers), per-line store and the promo code. `lineId`
 * is deliberately excluded — re-adding the same items is the same basket
 * for double-charge purposes, and a cleared-then-rebuilt basket is
 * released via the empty-cart transition, not via a fresh lineId.
 */
export function computeBasketHash(
  lines: readonly BasketHashLine[] | null | undefined,
  promoCode?: string | null,
): string {
  const safeLines = Array.isArray(lines) ? lines : [];
  return `bh_${fnvHash(
    JSON.stringify([
      safeLines.map((line) => [
        line.storeId ?? null,
        line.productId ?? null,
        line.quantity ?? null,
        line.unitPrice ?? line.price ?? null,
        line.notes ?? "",
        Array.isArray(line.customizations)
          ? line.customizations.map(customizationKey)
          : customizationKey(line.customizations),
        Array.isArray(line.modifiers)
          ? line.modifiers.map((m: unknown) => {
              const mod = (m ?? {}) as Record<string, unknown>;
              return `${mod.groupId ?? ""}:${mod.optionId ?? ""}`;
            })
          : [],
      ]),
      promoCode ?? null,
    ]),
  )}`;
}

/** Same emptiness rule the payment route has always used for the live cart. */
export function isBasketEmpty(lines: readonly BasketHashLine[] | null | undefined): boolean {
  if (!Array.isArray(lines)) return true;
  return !lines.some((line) => line.quantity == null || Number(line.quantity) > 0);
}

/**
 * True while a FINALIZED paid-basket guard must keep blocking: the live
 * basket is exactly the paid one. An empty or changed basket releases it;
 * a record with no finalized order (unresolved reconciliation) or no hash
 * (legacy) never auto-releases here — it stays fail-closed.
 */
export function isPaidBasketGuardActive(
  record: PaymentReconciliationRecord | null | undefined,
  liveBasketHash: string,
  liveCartEmpty: boolean,
): boolean {
  if (!record?.finalizedOrderId || !record.basketHash) return false;
  return !liveCartEmpty && liveBasketHash === record.basketHash;
}

/**
 * Release a finalized paid-basket guard once the cart is cleared or changed
 * to a different basket. Clears the durable record and the in-memory flag.
 * Returns true when a guard was released. Never releases an unresolved
 * (non-finalized) reconciliation record.
 */
export function releaseStalePaidBasketGuard(
  uid: string | null | undefined,
  liveBasketHash: string,
  liveCartEmpty: boolean,
): boolean {
  const record = loadPaymentReconciliation(uid);
  if (!record?.finalizedOrderId || !record.basketHash) return false;
  if (isPaidBasketGuardActive(record, liveBasketHash, liveCartEmpty)) return false;
  clearPaymentReconciliation(uid);
  usePaymentStore.getState().clearReconciliation();
  return true;
}

function reconKey(uid: string): string {
  // localStorage, not sessionStorage: an ambiguous payment must still block a
  // second charge after a new tab or an app restart, when the cart (also
  // localStorage) survives. The old per-tab guard died exactly then.
  return `burgonomics:payment_reconciliation:${uid}`;
}

export function persistPaymentReconciliation(
  uid: string | null | undefined,
  record: Omit<PaymentReconciliationRecord, "createdAt">,
): void {
  if (!uid || typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(reconKey(uid), JSON.stringify({ ...record, createdAt: Date.now() }));
  } catch {
    // storage unavailable; in-memory store still guards this tab
  }
}

export function loadPaymentReconciliation(
  uid: string | null | undefined,
): PaymentReconciliationRecord | null {
  if (!uid || typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(reconKey(uid));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PaymentReconciliationRecord;
    if (!parsed || typeof parsed.reason !== "string") return null;
    return {
      ...parsed,
      basketHash: typeof parsed.basketHash === "string" ? parsed.basketHash : null,
      finalizedOrderId:
        typeof parsed.finalizedOrderId === "string" ? parsed.finalizedOrderId : null,
      paymentId: typeof parsed.paymentId === "string" ? parsed.paymentId : null,
    };
  } catch {
    return null;
  }
}

export function clearPaymentReconciliation(uid: string | null | undefined): void {
  if (!uid || typeof localStorage === "undefined") return;
  try {
    localStorage.removeItem(reconKey(uid));
  } catch {
    // ignore
  }
}

export function hydratePaymentReconciliation(
  uid: string | null | undefined,
): PaymentReconciliationRecord | null {
  const rec = loadPaymentReconciliation(uid);
  if (rec) {
    usePaymentStore
      .getState()
      .setReconciliation(
        true,
        rec.reason,
        rec.internalOrderId,
        rec.gatewayOrderId,
        rec.basketHash ?? null,
        rec.finalizedOrderId ?? null,
      );
    usePaymentStore.getState().setInternalOrderId(rec.internalOrderId);
    usePaymentStore.getState().setGatewayOrderId(rec.gatewayOrderId);
  } else {
    usePaymentStore.getState().clearReconciliation();
  }
  return rec;
}

// -- Account isolation -------------------------------------------------
// The reconciliation RECORD is per-uid on disk, but this store is in memory:
// without this, a login/logout/account switch in the same tab would keep the
// previous account's pending flag and internal/gateway ids. Mirrors the
// ordersStore pattern (ordersStore.ts). The initial emit is ignored on
// purpose - a lazily loaded chunk must not wipe a payment already in flight.
let lastAuthUid: string | null | undefined;
const unsubscribeAuthUid = onAuthUidChange((uid) => {
  if (lastAuthUid === undefined) {
    lastAuthUid = uid;
    return;
  }
  if (uid === lastAuthUid) return;
  lastAuthUid = uid;
  usePaymentStore.getState().reset();
  hydratePaymentReconciliation(uid);
});

// HMR: re-evaluating this module must not stack a second auth listener on the
// store. This subscription is module-level by design, so there is no component
// unmount to leak from - module disposal is the only teardown that applies.
import.meta.hot?.dispose(() => unsubscribeAuthUid());
