/**
 * Cart persistence leaf (no imports).
 *
 * The cart is stored at ONE bare key (`burg.cart`) because a guest cart must
 * survive sign-in (CUS-04). It already carries the authoring uid inside its
 * zustand envelope; this module exposes the key and an owner reader so the
 * account-erasure sweep can attribute that bare row WITHOUT ever touching a
 * different account's (or a guest's) cart - and so the purge can verify the
 * deleted account's cart is really gone before it clears its pending marker.
 *
 * Imported by BOTH the cart store and `scopedPersistence`; it must stay a leaf
 * to avoid a store <-> persistence import cycle.
 */

export const CART_STORAGE_KEY = "burg.cart";

/** Older writers used these aliases; reads accept them, writes emit the first. */
export const AUTHORING_UID_KEYS = ["authoringUid", "ownerUid", "authorUid", "uid"] as const;

/**
 * Reads the authoring uid from a persisted cart RECORD (the zustand `state`
 * object or a legacy payload). `undefined` = absent/malformed (legacy/tampered),
 * `null` = explicitly guest-authored, a string = signed author.
 */
export function readPersistedAuthoringUid(
  record: Record<string, unknown>,
): string | null | undefined {
  for (const key of AUTHORING_UID_KEYS) {
    if (!(key in record)) continue;
    const value = record[key];
    if (value === null) return null;
    return typeof value === "string" && value.length > 0 ? value : undefined;
  }
  return undefined;
}

/**
 * Owner of a RAW `localStorage["burg.cart"]` value (a zustand persist envelope
 * `{ state, version }`). Anything unparseable or not an envelope reads as
 * `undefined` (unattributable) - the purge must never delete on a guess.
 */
export function readCartOwner(raw: string | null): string | null | undefined {
  if (raw === null) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const state = (parsed as { state?: unknown }).state;
    if (!state || typeof state !== "object" || Array.isArray(state)) return undefined;
    return readPersistedAuthoringUid(state as Record<string, unknown>);
  } catch {
    return undefined;
  }
}
