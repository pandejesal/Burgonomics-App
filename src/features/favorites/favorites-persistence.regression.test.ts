/** @vitest-environment jsdom */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { configureAuthUidSource } from "@/features/auth/utils/scopedPersistence";
import { useFavoritesStore } from "@/features/favorites/state/favoritesStore";
import { favoritesRepository } from "@/features/favorites/repositories/FavoritesRepository";
import type { Favorite } from "@/features/favorites/models";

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

const favoriteA: Favorite = {
  id: "fav-a",
  kind: "product",
  refId: "product-a",
  name: "A's favorite",
  addedAt: 1,
};
const favoriteB: Favorite = {
  id: "fav-b",
  kind: "combo",
  refId: "combo-b",
  name: "B's favorite",
  addedAt: 2,
};
const guestFavorite: Favorite = {
  id: "fav-guest",
  kind: "product",
  refId: "product-guest",
  name: "Guest favorite",
  addedAt: 3,
};

function seedScope(scopeUid: string | null, items: unknown[], version = 1) {
  const key = scopeUid ? `burg.favorites.local::${scopeUid}` : "burg.favorites.local";
  localStorage.setItem(key, JSON.stringify({ state: { items }, version }));
}

beforeEach(() => {
  localStorage.clear();
  authenticate(null);
  useFavoritesStore.getState().clear();
});

describe("favorites persistence hardening (regression)", () => {
  it("sanitizes malformed and duplicate persisted entries on account-scope load", () => {
    seedScope("account-a", [
      favoriteA,
      null,
      "junk",
      { id: 42, kind: "product", refId: "product-x", name: "Numeric id", addedAt: 1 },
      { id: "fav-bad-kind", kind: "bogus", refId: "thing", name: "Bad kind", addedAt: 1 },
      { id: "fav-no-name", kind: "product", refId: "product-y", addedAt: 1 },
      // Duplicate (kind, refId) under a different id.
      { id: "fav-a-dup", kind: "product", refId: "product-a", name: "Duplicate", addedAt: 9 },
      // Valid row whose optional fields are mistyped must be scrubbed, not trusted.
      {
        id: "fav-b",
        kind: "combo",
        refId: "combo-b",
        name: "Combo B",
        addedAt: "soon",
        imageUrl: 42,
        priceLabel: "₹199",
      },
    ]);

    authenticate("account-a");

    expect(useFavoritesStore.getState().items).toEqual([
      favoriteA,
      {
        id: "fav-b",
        kind: "combo",
        refId: "combo-b",
        name: "Combo B",
        addedAt: 0,
        priceLabel: "₹199",
      },
    ]);
  });

  it("migrates a version-0 payload on rehydrate instead of losing every favorite", async () => {
    authenticate("account-a");
    seedScope(
      "account-a",
      [
        favoriteA,
        // Pre-refId legacy row keyed by productId.
        {
          id: "fav-legacy",
          kind: "product",
          productId: "product-legacy",
          name: "Legacy",
          addedAt: 5,
        },
      ],
      0,
    );

    await useFavoritesStore.persist.rehydrate();

    expect(useFavoritesStore.getState().items).toEqual([
      favoriteA,
      {
        id: "fav-legacy",
        kind: "product",
        refId: "product-legacy",
        name: "Legacy",
        addedAt: 5,
      },
    ]);
  });

  it("sanitizes a same-version malformed payload on rehydrate", async () => {
    authenticate("account-a");
    seedScope("account-a", [favoriteB, null, { id: "x", kind: "nope", refId: "r", name: "N" }]);

    await useFavoritesStore.persist.rehydrate();

    expect(useFavoritesStore.getState().items).toEqual([favoriteB]);
  });

  it("does not leak the previous account into the new scope when rehydrate races an account switch", async () => {
    seedScope("account-a", [favoriteA]);
    seedScope("account-b", [favoriteB]);
    authenticate("account-a");
    expect(useFavoritesStore.getState().items).toEqual([favoriteA]);

    const pending = useFavoritesStore.persist.rehydrate() as unknown as Promise<void>;
    // Switch accounts while the async storage read is still in flight.
    authenticate("account-b");
    await pending;

    expect(useFavoritesStore.getState().items).toEqual([favoriteB]);
    expect(localStorage.getItem("burg.favorites.local::account-b")).not.toContain("fav-a");
    expect(localStorage.getItem("burg.favorites.local::account-a")).toContain("fav-a");
  });

  it("restores the guest scope (not the signed-in rows) when rehydrate races a sign-out", async () => {
    seedScope(null, [guestFavorite]);
    seedScope("account-a", [favoriteA]);
    authenticate("account-a");

    const pending = useFavoritesStore.persist.rehydrate() as unknown as Promise<void>;
    authenticate(null);
    await pending;

    expect(useFavoritesStore.getState().items).toEqual([guestFavorite]);
    expect(localStorage.getItem("burg.favorites.local")).toContain("fav-guest");
    expect(localStorage.getItem("burg.favorites.local")).not.toContain("fav-a");
    expect(localStorage.getItem("burg.favorites.local::account-a")).toContain("fav-a");
  });

  it("dedupes concurrent toggles and repeated adds by (kind, refId)", async () => {
    vi.useFakeTimers();
    try {
      authenticate("account-a");
      const input = { kind: "product" as const, refId: "product-a", name: "A's favorite" };
      const first = favoritesRepository.toggle(input);
      const second = favoritesRepository.toggle(input);
      await vi.runAllTimersAsync();

      expect(await first).toMatchObject({ success: true, data: { favorited: true } });
      expect(await second).toMatchObject({ success: true, data: { favorited: true } });
      expect(useFavoritesStore.getState().items).toHaveLength(1);

      useFavoritesStore.getState().add({ ...favoriteA, id: "fav-other-id" });
      useFavoritesStore.getState().add(favoriteA);
      const items = useFavoritesStore.getState().items;
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ kind: "product", refId: "product-a" });
    } finally {
      vi.useRealTimers();
    }
  });
});
