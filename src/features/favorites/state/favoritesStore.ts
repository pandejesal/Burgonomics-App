import { create } from "zustand";
import { persist, createJSONStorage } from "zustand/middleware";
import type { Favorite } from "@/features/favorites/models";
import {
  scopedNamespacedStorage,
  browserOrMemoryStorage,
  onAuthUidChange,
  readScopedPersisted,
} from "@/features/auth/utils/scopedPersistence";

// Never hydrate the old global key: its owner cannot be established.
const STORAGE_KEY = "burg.favorites.local";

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
      add: (f) => set((s) => ({ items: [f, ...s.items] })),
      remove: (id) => set((s) => ({ items: s.items.filter((x) => x.id !== id) })),
      clear: () => set({ items: [] }),
    }),
    {
      name: STORAGE_KEY,
      version: 1,
      storage: createJSONStorage(() => scopedNamespacedStorage(browserOrMemoryStorage())),
      skipHydration: true,
      partialize: (s) => ({ items: s.items }),
    },
  ),
);

const parsePersistedFavorites = (state: Record<string, unknown>): Favorite[] =>
  Array.isArray(state.items) ? (state.items as Favorite[]) : [];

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
