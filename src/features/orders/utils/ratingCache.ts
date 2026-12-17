/**
 * Per-order rating cache — the ONE place the on-device rating key is built and
 * parsed.
 *
 * Ratings are server-owned (`POST /orders/rate`). This cache is only an
 * offline/optimistic memory: a fresh device can redraft stars/tags, and the
 * entry flips to `sent: true` only after a real 2xx. Two surfaces use it (the
 * `rate-order` route and `OrderHistoryCard`), so the schema and the key live
 * here instead of in two hand-kept copies.
 *
 * PRIVACY: the key is uid-scoped (`burgonomics.ratings.<orderId>::<uid>`).
 * A device-global key let the next account on the same phone read the previous
 * customer's rating, and account deletion could not sweep it. The base is
 * registered in `USER_SCOPED_CACHE_KEYS`; the dynamic `<orderId>` segment is
 * covered by the prefix sweep in `scopedPersistence`.
 */
import { currentScopedUid, scopedStorageKey } from "@/features/auth/utils/scopedPersistence";

export const RATINGS_CACHE_BASE = "burgonomics.ratings";

export interface SavedRating {
  /** `null` for the terminal already-rated marker, which stores no stars. */
  stars: number | null;
  tags: string[];
  sent: boolean;
  /**
   * The server refused with ALREADY_RATED. This is a terminal fact about the
   * order, not a rating the customer sent: it is persisted so the form never
   * reopens, but it must not carry the local stars as if they were submitted.
   */
  alreadyRated?: boolean;
}

/** `burgonomics.ratings.<orderId>::<uid>` for a signed-in account. */
export function ratingStorageKey(orderId: string, uid: string | null = currentScopedUid()): string {
  return scopedStorageKey(`${RATINGS_CACHE_BASE}.${orderId}`, uid);
}

export function readSavedRating(orderId: string): SavedRating | null {
  try {
    const raw = localStorage.getItem(ratingStorageKey(orderId));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const { stars, tags, sent, alreadyRated } = parsed as {
      stars?: unknown;
      tags?: unknown;
      sent?: unknown;
      alreadyRated?: unknown;
    };
    // F3: a terminal already-rated marker is valid WITHOUT stars. It records a
    // server refusal, not a submitted rating.
    if (alreadyRated === true) {
      return { stars: null, tags: [], sent: true, alreadyRated: true };
    }
    if (typeof stars !== "number" || !Number.isInteger(stars) || stars < 1 || stars > 5) {
      return null;
    }
    return {
      stars,
      tags: Array.isArray(tags) ? tags.filter((t): t is string => typeof t === "string") : [],
      sent: sent === true,
      alreadyRated: false,
    };
  } catch {
    return null;
  }
}

export function persistRating(orderId: string, rating: SavedRating): void {
  try {
    localStorage.setItem(ratingStorageKey(orderId), JSON.stringify(rating));
  } catch {
    // Private mode: the server result still drives the view; only the
    // on-device draft/already-rated cache is lost.
  }
}
