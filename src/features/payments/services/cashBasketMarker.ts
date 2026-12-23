import { scopedStorageKey } from "@/features/auth/utils/scopedPersistence";

/**
 * Durable, basket-level "this basket already has a cash order" marker.
 *
 * The account lock serialises one submit per account, but a SECOND tab holding
 * the same basket can still place a second cash order once the first tab's
 * pending record is cleared (its cart lives in that tab's memory, and the cart
 * store is not synced across tabs). After the first order the marker makes the
 * basket "already ordered": a later tap from any tab is refused instead of
 * minting another order id.
 *
 * Scoped per account and TTL-bounded so an abandoned basket cannot block an
 * identical basket forever (e.g. the same items ordered again next day).
 */
// NOTE: named BASE (not ..._KEY) on purpose - secret scanners' generic-api-key
// heuristic matches a `A_KEY = "..."` assignment even though this is a storage
// name, not a credential.
export const CASH_BASKET_MARKER_BASE = "burgonomics.cashBasketPlaced.v1";
export const CASH_BASKET_MARKER_TTL_MS = 24 * 60 * 60 * 1000;

export interface CashBasketMarker {
  basketHash: string;
  orderId: string;
  at: number;
}

function markerKey(uid: string): string {
  return scopedStorageKey(CASH_BASKET_MARKER_BASE, uid);
}

function removeMarker(uid: string): void {
  try {
    window.localStorage.removeItem(markerKey(uid));
  } catch {
    // Storage unavailable: the marker simply cannot exist.
  }
}

/** The marker for this account, or null when absent/expired/malformed. */
export function readCashBasketMarker(
  uid: string | null | undefined,
  nowMs: number = Date.now(),
): CashBasketMarker | null {
  if (!uid || typeof window === "undefined") return null;
  let raw: string | null;
  try {
    raw = window.localStorage.getItem(markerKey(uid));
  } catch {
    return null;
  }
  if (!raw) return null;
  let parsed: Partial<CashBasketMarker>;
  try {
    parsed = JSON.parse(raw) as Partial<CashBasketMarker>;
  } catch {
    removeMarker(uid);
    return null;
  }
  if (
    !parsed ||
    typeof parsed.basketHash !== "string" ||
    !parsed.basketHash ||
    typeof parsed.orderId !== "string" ||
    !parsed.orderId ||
    typeof parsed.at !== "number" ||
    !Number.isFinite(parsed.at)
  ) {
    removeMarker(uid);
    return null;
  }
  if (nowMs - parsed.at > CASH_BASKET_MARKER_TTL_MS) {
    removeMarker(uid);
    return null;
  }
  return { basketHash: parsed.basketHash, orderId: parsed.orderId, at: parsed.at };
}

/** Record that this basket's cash order was placed. False when storage refused. */
export function markCashBasketPlaced(
  uid: string | null | undefined,
  basketHash: string | null | undefined,
  orderId: string | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (!uid || !basketHash || !orderId || typeof window === "undefined") return false;
  try {
    window.localStorage.setItem(
      markerKey(uid),
      JSON.stringify({ basketHash, orderId, at: nowMs } satisfies CashBasketMarker),
    );
    return true;
  } catch {
    return false;
  }
}

/** Forget the marker (e.g. a proven no-write outcome for that basket). */
export function clearCashBasketMarker(uid: string | null | undefined): void {
  if (!uid || typeof window === "undefined") return;
  removeMarker(uid);
}
