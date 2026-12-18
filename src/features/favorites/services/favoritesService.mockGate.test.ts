/** @vitest-environment jsdom */
/**
 * W7-R1-F1: favourites are DEVICE-LOCAL persistence, not a server mock.
 *
 * The service used to fail closed with FAVORITES_NOT_CONFIGURED whenever
 * `import.meta.env.DEV` was false, so every production build shipped dead
 * hearts, a dead /profile/favorites screen and a dead home rail. These tests
 * pin the opposite: in a production build (DEV=false) add/remove/toggle
 * succeed, the scoped localStorage row is written, and the next load
 * rehydrates it. The auth-revision fence survives.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configureAuthUidSource, scopedStorageKey } from "@/features/auth/utils/scopedPersistence";
import { favoritesService } from "./favoritesService";
import { favoritesRepository } from "../repositories/FavoritesRepository";
import { useFavoritesStore } from "../state/favoritesStore";
import type { Favorite } from "@/features/favorites/models";

const env = import.meta.env as unknown as Record<string, unknown>;
const savedDev = env.DEV;

let uid: string | null = null;
let notify: (state: { user: { id: string } | null }) => void;
configureAuthUidSource({
  getUid: () => uid,
  subscribe: (listener) => {
    notify = listener;
    return () => {};
  },
});
function authenticate(nextUid: string | null) {
  uid = nextUid;
  notify({ user: uid ? { id: uid } : null });
}

const STORAGE_KEY = "burg.favorites.local";

const favorite: Favorite = {
  id: "fav-a",
  kind: "product",
  refId: "product-a",
  name: "A's favorite",
  addedAt: 1,
};

const readScope = (scopeUid: string | null): string | null =>
  localStorage.getItem(scopedStorageKey(STORAGE_KEY, scopeUid));

beforeEach(() => {
  localStorage.clear();
  authenticate(null);
  useFavoritesStore.getState().clear();
  authenticate("account-prod");
});

afterEach(() => {
  env.DEV = savedDev;
  vi.useRealTimers();
});

describe("favoritesService local persistence (production build)", () => {
  it("add/remove/list resolve successfully when DEV is false", async () => {
    env.DEV = false;

    await expect(favoritesService.add(favorite)).resolves.toMatchObject({
      success: true,
      data: favorite,
    });
    await expect(favoritesService.remove(favorite.id)).resolves.toMatchObject({
      success: true,
      data: { id: favorite.id },
    });
    await expect(favoritesService.list()).resolves.toMatchObject({ success: true, data: [] });
  });

  it("toggling in production persists the row under the signed-in scope", async () => {
    env.DEV = false;

    const res = await favoritesRepository.toggle({
      kind: "product",
      refId: "product-a",
      name: "A's favorite",
    });

    expect(res).toMatchObject({ success: true, data: { favorited: true } });
    expect(useFavoritesStore.getState().items).toHaveLength(1);
    const row = readScope("account-prod");
    expect(row, "scoped favourites row").not.toBeNull();
    expect(row).toContain("product-a");
    // A guest/other-account scope must not receive the signed-in write.
    expect(readScope(null) ?? "").not.toContain("product-a");
  });

  it("rehydrates the persisted production row on the next load", async () => {
    env.DEV = false;
    await favoritesRepository.toggle({
      kind: "product",
      refId: "product-a",
      name: "A's favorite",
    });
    // The exact payload this build wrote — a next app load reads it back.
    const written = readScope("account-prod");
    expect(written).not.toBeNull();
    useFavoritesStore.setState({ items: [] });
    localStorage.setItem(scopedStorageKey(STORAGE_KEY, "account-prod"), written!);
    expect(useFavoritesStore.getState().items).toHaveLength(0);

    await useFavoritesStore.persist.rehydrate();

    expect(useFavoritesStore.getState().items).toMatchObject([
      { kind: "product", refId: "product-a", name: "A's favorite" },
    ]);
  });

  it("removing in production succeeds and drops the stored row", async () => {
    env.DEV = false;
    await favoritesRepository.toggle({
      kind: "product",
      refId: "product-a",
      name: "A's favorite",
    });
    const [stored] = useFavoritesStore.getState().items;

    const res = await favoritesRepository.remove(stored.id);

    expect(res).toMatchObject({ success: true });
    expect(useFavoritesStore.getState().items).toHaveLength(0);
    expect(readScope("account-prod") ?? "").not.toContain(stored.id);
  });

  it("does not complete a pending mutation after the account changes", async () => {
    env.DEV = false;
    vi.useFakeTimers();

    const pending = favoritesRepository.toggle({
      kind: "product",
      refId: "product-a",
      name: "A's favorite",
    });
    // Account switch while the local boundary is still in flight.
    authenticate("account-other");
    await vi.runAllTimersAsync();

    await expect(pending).resolves.toMatchObject({
      success: false,
      error: { code: "AUTH_CHANGED" },
    });
    expect(useFavoritesStore.getState().items).toHaveLength(0);
  });
});
