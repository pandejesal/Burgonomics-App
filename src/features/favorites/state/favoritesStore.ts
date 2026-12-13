import { create } from "zustand";
import { persist, createJSONStorage } from "zustand/middleware";
import type { Favorite, FavoriteKind } from "@/features/favorites/models";
import {
  scopedNamespacedStorage,
  browserOrMemoryStorage,
  currentScopedUid,
  onAuthUidChange,
  readScopedPersisted,
} from "@/features/auth/utils/scopedPersistence";

// Never hydrate the old global key: its owner cannot be established.
const STORAGE_KEY = "burg.favorites.local";

const FAVORITE_KINDS: ReadonlySet<string> = new Set(["product", "combo", "category"]);
const OPTIONAL_STRING_KEYS = ["imageUrl", "fallbackImageUrl", "priceLabel"] as const;

/**
 * One persisted entry -> a Favorite, or null when it cannot be trusted.
 * Persisted rows are device-editable JSON: a null entry, a numeric id, an
 * unknown kind or a missing name/refId used to flow verbatim into the UI
 * (crashing name searches and rendering junk rows).
 */
function sanitizeFavorite(value: unknown): Favorite | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  // Pre-refId legacy rows keyed the target as productId.
  const refId = row.refId ?? row.productId;
  if (typeof row.id !== "string" || !row.id) return null;
  if (typeof row.kind !== "string" || !FAVORITE_KINDS.has(row.kind)) return null;
  if (typeof refId !== "string" || !refId) return null;
  if (typeof row.name !== "string" || !row.name) return null;
  const favorite: Favorite = {
    id: row.id,
    kind: row.kind as FavoriteKind,
    refId,
    name: row.name,
    addedAt:
      typeof row.addedAt === "number" && Number.isFinite(row.addedAt) ? row.addedAt : 0,
  };
  for (const key of OPTIONAL_STRING_KEYS) {
    const optional = row[key];
    if (typeof optional === "string" && optional) favorite[key] = optional;
  }
  return favorite;
}

/**
 * Sanitizes a persisted favorites payload: drops malformed entries and
 * de-duplicates by id and by (kind, refId). Accepts the legacy `favorites`
 * field as an alias of `items` for pre-v1 payloads.
 */
const parsePersistedFavorites = (state: Record<string, unknown>): Favorite[] => {
  const raw = Array.isArray(state.items)
    ? state.items
    : Array.isArray(state.favorites)
      ? state.favorites
      : [];
  const seenIds = new Set<string>();
  const seenRefs = new Set<string>();
  const items: Favorite[] = [];
  for (const entry of raw) {
    const favorite = sanitizeFavorite(entry);
    if (!favorite) continue;
    const refKey = `${favorite.kind}:${favorite.refId}`;
    if (seenIds.has(favorite.id) || seenRefs.has(refKey)) continue;
    seenIds.add(favorite.id);
    seenRefs.add(refKey);
    items.push(favorite);
  }
  return items;
};

interface FavoritesState {
  items: Favorite[];
  add: (f: Favorite) => void;
  remove: (id: string) => void;
  clear: () => void;
}

export const useFavoritesStore = create<FavoritesState>()(
  persist(
    (set) => ({
      items: [],
      // A favorite is unique by id and by (kind, refId): concurrent toggles
      // that both pass the repository check must not duplicate the row.
      add: (f) =>
        set((s) => ({
          items: [
            f,
            ...s.items.filter(
              (x) => x.id !== f.id && !(x.kind === f.kind && x.refId === f.refId),
            ),
          ],
        })),
      remove: (id) => set((s) => ({ items: s.items.filter((x) => x.id !== id) })),
      clear: () => set({ items: [] }),
    }),
    {
      name: STORAGE_KEY,
      version: 1,
      storage: createJSONStorage(() => scopedNamespacedStorage(browserOrMemoryStorage())),
      skipHydration: true,
      partialize: (s) => ({ items: s.items }),
      // Same-version payloads never reach migrate, so merge sanitizes every
      // rehydrate; a missing payload leaves current state untouched.
      merge: (persistedState, currentState) => {
        if (!persistedState || typeof persistedState !== "object") return { ...currentState };
        return {
          ...currentState,
          items: parsePersistedFavorites(persistedState as Record<string, unknown>),
        };
      },
      // v0 payloads (written before `version: 1`) previously hit zustand's
      // "couldn't be migrated" path and silently lost every favorite.
      migrate: (persisted) => ({
        items: parsePersistedFavorites((persisted ?? {}) as Record<string, unknown>),
      }),
      onRehydrateStorage: () => {
        const uidAtHydrationStart = currentScopedUid();
        return () => {
          // An auth switch during the async storage read lands the previous
          // scope's rows — and persist would write them under the new uid.
          // Re-scope to the now-current account instead of trusting that
          // hydration (covers account switch and sign-out-to-guest alike).
          if (currentScopedUid() === uidAtHydrationStart) return;
          const items = readScopedPersisted<Favorite[]>(
            STORAGE_KEY,
            currentScopedUid(),
            parsePersistedFavorites,
            [],
          );
          useFavoritesStore.setState({ items });
        };
      },
    },
  ),
);

let lastKnownUid: string | null = null;
onAuthUidChange((uid) => {
  const previousUid = lastKnownUid;
  lastKnownUid = uid;
  // Cold-start/initial null (no signed-in uid seen yet) must not wipe
  // guest favorites; only a real signed-in -> null transition re-scopes.
  if (!uid && !previousUid) return;
  // Read the incoming scope BEFORE setState's synchronous persist write.
  // On sign-out uid is already null, so that write lands in the GUEST
  // scope: restoring the guest rows (instead of []) echoes them back and
  // leaves every signed-in scope untouched.
  const items = readScopedPersisted<Favorite[]>(STORAGE_KEY, uid, parsePersistedFavorites, []);
  useFavoritesStore.setState({ items });
});
