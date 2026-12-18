/**
 * FavoritesService — the async boundary for DEVICE-LOCAL favourites.
 *
 * Favourites are a real, implemented feature that persists on this device:
 * `useFavoritesStore` writes them to the per-account scoped key
 * `burg.favorites.local::<uid>` (listed in `USER_SCOPED_CACHE_KEYS`, so an
 * account deletion erases them). This build has no `/v1/favorites` server
 * route, and nothing here claims one: the service returns only the request
 * envelope for the local operation, and the repository performs the store
 * mutation once the boundary resolves.
 *
 * That is why there is NO DEV gate any more (W7-R1-F1): gating the boundary
 * on `import.meta.env.DEV` made every heart, the /profile/favorites screen and
 * the home rail dead in production while the same screens worked in dev. A
 * local write is not a simulated server success — it is the feature.
 *
 * The auth-revision fence stays: a pending local operation must never
 * complete after the signed-in account changed mid-flight.
 */
import { delay, ok, fail, type ApiResult } from "@/core/network/http";
import type { Favorite } from "@/features/favorites/models";
import { onAuthUidChange } from "@/features/auth/utils/scopedPersistence";

// Local-only: never complete a pending mutation in another account.
let authRevision = 0;
onAuthUidChange(() => {
  authRevision += 1;
});

/** Request boundary shared by every local favourites operation. */
async function localResult<T>(data: T, milliseconds: number): Promise<ApiResult<T>> {
  const revision = authRevision;
  await delay(milliseconds);
  return revision === authRevision
    ? ok(data)
    : fail("AUTH_CHANGED", "Your session changed. Please try again.");
}

export const favoritesService = {
  async list(): Promise<ApiResult<Favorite[]>> {
    return localResult([], 120);
  },
  async add(_fav: Favorite): Promise<ApiResult<Favorite>> {
    return localResult(_fav, 100);
  },
  async remove(_id: string): Promise<ApiResult<{ id: string }>> {
    return localResult({ id: _id }, 100);
  },
};
