import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ApiResult } from "@/core/network/http";
import type { Product } from "@/features/menu/models";

/**
 * loadMore scoping/race regressions:
 * - loadMore must not append a page fetched for a NEW query (typed, debounce
 *   still pending) or a different STORE onto results from the previous
 *   search — page/total/pageSize on screen still describe the old search.
 * - A stale loadMore resolving must not clear `loadingMore` while a newer
 *   loadMore is in flight.
 * - Duplicates *within* an incoming page must be deduped, not only against
 *   results already on screen.
 */
const repo = vi.hoisted(() => ({
  search: vi.fn(),
  suggest: vi.fn(),
  listTrending: vi.fn(),
}));

vi.mock("@/features/menu/repositories/MenuRepository", () => ({ menuRepository: repo }));

import { useSearchStore } from "./searchStore";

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

const pageResult = (ids: string[], page: number, pageSize: number, total: number) =>
  ok({ items: ids.map(product), page, pageSize, total });

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type SearchArgs = [
  string | undefined,
  string,
  { kind?: string; page?: number; pageSize?: number }?,
];

describe("searchStore loadMore scoping and races", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useSearchStore.getState().reset();
    useSearchStore.setState({ recent: [] });
  });

  it("does not append a pending new query's page to the previous query's results", async () => {
    repo.search.mockImplementation(
      async (_store: string | undefined, _q: string, opts?: SearchArgs[2]) =>
        opts?.page ? pageResult(["pasta_p2"], 2, 1, 5) : pageResult(["pizza_p1"], 1, 1, 5),
    );

    useSearchStore.getState().setQuery("pizza");
    await useSearchStore.getState().submit("store_a");
    expect(useSearchStore.getState().results.map((r) => r.id)).toEqual(["pizza_p1"]);

    // User types a new query; the 300ms debounce has not submitted yet, so
    // the previous results/page/total are still on screen.
    useSearchStore.getState().setQuery("pasta");
    await useSearchStore.getState().loadMore("store_a");

    expect(repo.search).toHaveBeenCalledTimes(1); // only the pizza submit
    expect(useSearchStore.getState().results.map((r) => r.id)).toEqual(["pizza_p1"]);
  });

  it("does not append another store's page onto the current store's results", async () => {
    repo.search.mockImplementation(
      async (_store: string | undefined, _q: string, opts?: SearchArgs[2]) =>
        opts?.page ? pageResult(["store_b_p2"], 2, 1, 5) : pageResult(["store_a_p1"], 1, 1, 5),
    );

    useSearchStore.getState().setQuery("pizza");
    await useSearchStore.getState().submit("store_a");

    await useSearchStore.getState().loadMore("store_b");

    expect(repo.search).toHaveBeenCalledTimes(1);
    expect(useSearchStore.getState().results.map((r) => r.id)).toEqual(["store_a_p1"]);
  });

  it("a stale loadMore does not clear loadingMore owned by a newer loadMore", async () => {
    let handler: (...args: SearchArgs) => Promise<unknown> = async () =>
      pageResult(["pizza_p1"], 1, 1, 10);
    repo.search.mockImplementation((...args: SearchArgs) => handler(...args));

    useSearchStore.getState().setQuery("pizza");
    await useSearchStore.getState().submit("store_a");

    // First loadMore hangs in flight.
    const stale = deferred<ReturnType<typeof pageResult>>();
    handler = () => stale.promise;
    const staleLoad = useSearchStore.getState().loadMore("store_a");
    expect(useSearchStore.getState().loadingMore).toBe(true);

    // A new search supersedes it, then a second loadMore starts.
    handler = async () => pageResult(["pasta_p1"], 1, 1, 10);
    useSearchStore.getState().setQuery("pasta");
    await useSearchStore.getState().submit("store_a");

    const fresh = deferred<ReturnType<typeof pageResult>>();
    handler = () => fresh.promise;
    const freshLoad = useSearchStore.getState().loadMore("store_a");
    expect(useSearchStore.getState().loadingMore).toBe(true);

    // The stale page lands last: it must be dropped AND must not flip off
    // the newer request's loading flag.
    stale.resolve(pageResult(["stale_p2"], 2, 1, 10));
    await staleLoad;
    expect(useSearchStore.getState().loadingMore).toBe(true);
    expect(useSearchStore.getState().results.map((r) => r.id)).toEqual(["pasta_p1"]);

    fresh.resolve(pageResult(["pasta_p2"], 2, 1, 10));
    await freshLoad;
    expect(useSearchStore.getState().loadingMore).toBe(false);
    expect(useSearchStore.getState().results.map((r) => r.id)).toEqual(["pasta_p1", "pasta_p2"]);
  });

  it("dedupes duplicates inside the incoming page, not only against existing results", async () => {
    repo.search.mockImplementation(
      async (_store: string | undefined, _q: string, opts?: SearchArgs[2]) =>
        opts?.page
          ? pageResult(["p2", "p3", "p3", "p4"], 2, 4, 10)
          : pageResult(["p1", "p2"], 1, 2, 10),
    );

    useSearchStore.getState().setQuery("pizza");
    await useSearchStore.getState().submit("store_a");
    await useSearchStore.getState().loadMore("store_a");

    expect(useSearchStore.getState().results.map((r) => r.id)).toEqual(["p1", "p2", "p3", "p4"]);
  });
});
