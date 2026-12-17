/** @vitest-environment jsdom */
/**
 * P2 regressions:
 * - Recent queries persisted under one global key, so the next account (and
 *   an erased account's remnant) inherited them. Now scoped per uid
 *   (`burg.search::<uid>`, guest = bare key) and re-scoped on uid change.
 * - A store switch did not bump requestSeq: the search screen refetches
 *   trending for the new store immediately, but a still-in-flight previous
 *   store search resolving in that window painted the old store's results
 *   onto the new store. Any action carrying a new storeId now invalidates it.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ApiResult } from "@/core/network/http";
import type { Product } from "@/features/menu/models";

const repo = vi.hoisted(() => ({
  search: vi.fn(),
  suggest: vi.fn(),
  listTrending: vi.fn(),
}));

vi.mock("@/features/menu/repositories/MenuRepository", () => ({ menuRepository: repo }));

import { useSearchStore, SEARCH_RECENT_STORAGE_KEY } from "./searchStore";
import { configureAuthUidSource } from "@/features/auth/utils/scopedPersistence";

// Fake auth uid source (authStore registers the real one in prod).
let currentUid: string | null = null;
const uidListeners = new Set<(s: { user?: { id?: string } | null }) => void>();
configureAuthUidSource({
  getUid: () => currentUid,
  subscribe: (listener) => {
    uidListeners.add(listener);
    return () => {
      uidListeners.delete(listener);
    };
  },
});
const setUid = (uid: string | null) => {
  currentUid = uid;
  for (const listener of uidListeners) listener({ user: uid ? { id: uid } : null });
};

const ok = <T>(data: T): ApiResult<T> => ({ success: true, data });
const product = (id: string): Product =>
  ({
    id,
    categoryId: "cat",
    categoryName: "Cat",
    name: id,
    price: 100,
    veg: true,
    inStock: true,
  }) as Product;
const pageResult = (ids: string[]) =>
  ok({ items: ids.map(product), page: 1, pageSize: 20, total: ids.length });

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("searchStore uid-scoped recents and store-switch races", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    setUid(null);
    useSearchStore.getState().reset();
    useSearchStore.setState({ recent: [] });
    repo.listTrending.mockResolvedValue(ok([]));
  });

  it("scopes recent queries per uid: next account and guest see none, owner restored", async () => {
    repo.search.mockResolvedValue(pageResult(["pizza_p1"]));

    setUid("uid_a");
    useSearchStore.getState().setQuery("pizza");
    await useSearchStore.getState().submit("store_a");
    expect(useSearchStore.getState().recent).toEqual(["pizza"]);
    expect(window.localStorage.getItem(`${SEARCH_RECENT_STORAGE_KEY}::uid_a`)).toContain("pizza");
    // The bare (guest) key may exist as an empty row, but never with uid_a's query.
    expect(window.localStorage.getItem(SEARCH_RECENT_STORAGE_KEY) ?? "").not.toContain("pizza");

    setUid("uid_b");
    expect(useSearchStore.getState().recent).toEqual([]);

    setUid("uid_a");
    expect(useSearchStore.getState().recent).toEqual(["pizza"]);

    setUid(null);
    expect(useSearchStore.getState().recent).toEqual([]);
  });

  it("store switch bumps the search sequence: late previous-store response never paints", async () => {
    const stale = deferred<ReturnType<typeof pageResult>>();
    repo.search.mockImplementationOnce(() => stale.promise);

    useSearchStore.getState().setQuery("pizza");
    const staleSubmit = useSearchStore.getState().submit("store_a");
    expect(useSearchStore.getState().status).toBe("loading");

    // Screen refetches trending for the new store before any new submit.
    await useSearchStore.getState().fetchTrending("store_b");

    stale.resolve(pageResult(["store_a_p1"]));
    await staleSubmit;
    expect(useSearchStore.getState().results).toEqual([]);
    expect(useSearchStore.getState().status).not.toBe("ready");

    repo.search.mockResolvedValueOnce(pageResult(["store_b_p1"]));
    await useSearchStore.getState().submit("store_b");
    expect(useSearchStore.getState().results.map((r) => r.id)).toEqual(["store_b_p1"]);
  });
});
