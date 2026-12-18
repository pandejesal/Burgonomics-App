/**
 * FavoritesRepository — the single UI-facing surface for favorites.
 *
 * Favourites persist on THIS device: `useFavoritesStore` owns the scoped
 * `burg.favorites.local::<uid>` rows and this class is the only writer. Nothing
 * here talks to a server (see `favoritesService`). The endpoints below are what
 * a future cross-device sync would call:
 *   list()   → GET /v1/favorites
 *   add()    → POST /v1/favorites
 *   remove() → DELETE /v1/favorites/:id
 */
import type { ApiResult } from "@/core/network/http";
import { ok } from "@/core/network/http";
import { generateSecureId } from "@/shared/utils/cryptoUtils";
import { favoritesService } from "@/features/favorites/services/favoritesService";
import { useFavoritesStore } from "@/features/favorites/state/favoritesStore";
import type { Favorite, FavoriteKind } from "@/features/favorites/models";

export class FavoritesRepository {
  readonly name = "FavoritesRepository";

  list(): Favorite[] {
    // Copy: callers must never mutate (or retain a live view of) store state.
    return [...useFavoritesStore.getState().items];
  }

  listByKind(kind: FavoriteKind): Favorite[] {
    return this.list().filter((f) => f.kind === kind);
  }

  isFavorited(kind: FavoriteKind, refId: string): boolean {
    return this.list().some((f) => f.kind === kind && f.refId === refId);
  }

  async toggle(fav: Omit<Favorite, "id" | "addedAt">): Promise<ApiResult<{ favorited: boolean }>> {
    const existing = this.list().find((f) => f.kind === fav.kind && f.refId === fav.refId);
    if (existing) {
      const res = await favoritesService.remove(existing.id);
      if (!res.success) return res;
      useFavoritesStore.getState().remove(existing.id);
      return ok({ favorited: false });
    }
    const record: Favorite = {
      ...fav,
      id: `fav_${Date.now().toString(36)}_${generateSecureId(4)}`,
      addedAt: Date.now(),
    };
    const res = await favoritesService.add(record);
    if (!res.success) return res;
    // A concurrent toggle may have landed the same favorite while this
    // request was in flight; re-check synchronously before mutating so a
    // stale pre-await lookup cannot duplicate (or resurrect) the row.
    if (this.list().some((f) => f.kind === fav.kind && f.refId === fav.refId)) {
      return ok({ favorited: true });
    }
    useFavoritesStore.getState().add(record);
    return ok({ favorited: true });
  }

  async remove(id: string): Promise<ApiResult<void>> {
    const res = await favoritesService.remove(id);
    if (!res.success) return res;
    useFavoritesStore.getState().remove(id);
    return ok(undefined);
  }

  clear() {
    useFavoritesStore.getState().clear();
  }
}

export const favoritesRepository = new FavoritesRepository();
