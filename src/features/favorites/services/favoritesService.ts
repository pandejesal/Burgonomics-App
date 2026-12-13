/**
 * FavoritesService — DEV-only mock implementation of the future
 *   GET    /v1/favorites
 *   POST   /v1/favorites
 *   DELETE /v1/favorites/:id
 * endpoints. State lives in the store; this layer simulates latency.
 *
 * Production builds have no favorites backend yet, so every operation
 * fails closed instead of reporting a simulated success as a real one.
 */
import { delay, ok, fail, type ApiResult } from "@/core/network/http";
import type { Favorite } from "@/features/favorites/models";
import { onAuthUidChange } from "@/features/auth/utils/scopedPersistence";

// Local-only mock: never complete a pending mutation in another account.
let authRevision = 0;
onAuthUidChange(() => {
  authRevision += 1;
});

const NOT_CONFIGURED_CODE = "FAVORITES_NOT_CONFIGURED";

function isMockEnabled(): boolean {
  return import.meta.env?.DEV === true;
}

async function localResult<T>(data: T, milliseconds: number): Promise<ApiResult<T>> {
  if (!isMockEnabled()) {
    return fail(
      NOT_CONFIGURED_CODE,
      "Favorites are unavailable: no favorites backend is configured for this build.",
    );
  }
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
