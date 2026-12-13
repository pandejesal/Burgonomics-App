import { create } from "zustand";
import { persist, createJSONStorage } from "zustand/middleware";
import { menuRepository } from "@/features/menu/repositories/MenuRepository";
import type { MenuSearchKind } from "@/features/menu/services/menuService";
import type { Product, SearchSuggestion } from "@/features/menu/models";

/**
 * Search feature state — recent queries persist locally, results and
 * suggestions come from the repository.
 */
export type SearchKind = MenuSearchKind;

interface SearchState {
  query: string;
  status: "idle" | "loading" | "ready" | "empty" | "error";
  results: Product[];
  suggestions: SearchSuggestion[];
  trending: SearchSuggestion[];
  recent: string[];
  kind: SearchKind;
  error?: string;
  /** Key (`store|query|kind`) of the in-flight or last completed search. */
  activeKey?: string;
  /** Server-reported total hits for the active search (all pages). */
  total: number;
  /** Last fetched page (1-based; 0 before any search). */
  page: number;
  /** Page size the server answered with; drives subsequent page requests. */
  pageSize: number;
  loadingMore: boolean;
  /**
   * Last query value the `/search` route wrote to — or adopted from — the URL.
   * The route ignores a URL `q` equal to this value: it is the value the URL
   * itself was generated from, so re-applying it (e.g. when only kind/filter
   * changed while a debounce was pending) would revert newer typed input.
   */
  lastUrlSyncedQuery?: string;

  markUrlSynced: (q?: string) => void;
  setQuery: (q: string) => void;
  setKind: (k: SearchKind) => void;
  submit: (storeId?: string) => Promise<void>;
  loadMore: (storeId?: string) => Promise<void>;
  fetchSuggestions: (storeId?: string) => Promise<void>;
  fetchTrending: (storeId?: string) => Promise<void>;
  clearRecent: () => void;
  removeRecent: (q: string) => void;
  reset: () => void;
}

const MAX_RECENT = 8;

/** First-page size used before the server reports its own in a response. */
const DEFAULT_PAGE_SIZE = 20;

/**
 * Monotonic submission token. A slow earlier search resolving after a newer
 * one would otherwise write stale results (and a stale loading/error state)
 * over the screen.
 */
let requestSeq = 0;

/**
 * Last-wins tokens for the secondary lists. They are keyed separately from
 * `requestSeq` because a store switch refetches trending/suggestions without
 * changing the query, so a slow response for the previous store can otherwise
 * land after the new store's data and render as current.
 */
let trendingSeq = 0;
let suggestSeq = 0;
/** Store scope of the most recent list request; a late response for the
 * previous store is dropped instead of relabelled. */
let listScope: string | undefined;

const scopeOf = (storeId?: string) => storeId ?? "";

export const useSearchStore = create<SearchState>()(
  persist(
    (set, get) => ({
      query: "",
      status: "idle",
      results: [],
      suggestions: [],
      trending: [],
      recent: [],
      kind: "all",
      total: 0,
      page: 0,
      pageSize: DEFAULT_PAGE_SIZE,
      loadingMore: false,

      markUrlSynced(q) {
        if (q !== get().lastUrlSyncedQuery) set({ lastUrlSyncedQuery: q });
      },

      setQuery(q) {
        const changed = q !== get().query;
        if (changed) requestSeq++;
        set({ query: q, ...(changed ? { activeKey: undefined } : {}) });
        if (!q.trim()) {
          // Clearing the box also clears the dedupe key, so re-typing a term
          // that was already searched searches again instead of staying idle.
          set({
            suggestions: [],
            results: [],
            status: "idle",
            error: undefined,
            activeKey: undefined,
            total: 0,
            page: 0,
            loadingMore: false,
          });
        }
      },

      setKind(k) {
        const changed = k !== get().kind;
        if (changed) requestSeq++;
        set({ kind: k, ...(changed ? { activeKey: undefined } : {}) });
      },

      async submit(storeId) {
        const q = get().query.trim();
        if (!q) return;
        const kind = get().kind;
        const key = `${storeId ?? ""}|${q.toLowerCase()}|${kind}`;

        // One repository call per user intent: a deep link submits from the
        // URL sync effect AND from the 300ms debounce, Enter races the pending
        // debounce, and a kind tab re-submit reuses the same query. Same key
        // means the work is already running or already on screen — only a
        // failure may retry it.
        if (get().activeKey === key && get().status !== "error") return;

        const seq = ++requestSeq;
        set({ status: "loading", error: undefined, activeKey: key });
        try {
          const res = await menuRepository.search(storeId, q, { kind });
          if (seq !== requestSeq) return; // a newer search owns the screen
          if (!res.success) {
            set({ status: "error", error: res.error.message, results: [], total: 0, page: 0 });
            return;
          }
          const items = res.data.items;
          set((s) => ({
            status: items.length ? "ready" : "empty",
            results: items,
            // Retain the server total/page so the UI counts all hits, not
            // just this first page, and can page beyond it via loadMore().
            total: res.data.total ?? items.length,
            page: res.data.page ?? 1,
            pageSize:
              res.data.pageSize && res.data.pageSize > 0
                ? res.data.pageSize
                : items.length > 0
                  ? items.length
                  : DEFAULT_PAGE_SIZE,
            loadingMore: false,
            recent: [q, ...s.recent.filter((x) => x !== q)].slice(0, MAX_RECENT),
          }));
        } catch {
          // A rejected repository call must not strand the UI on the loading
          // skeleton forever.
          if (seq !== requestSeq) return;
          set({
            status: "error",
            error: "Search failed. Please try again.",
            results: [],
            total: 0,
            page: 0,
            loadingMore: false,
          });
        }
      },

      async loadMore(storeId) {
        const { query, kind, status, results, total, page, pageSize, loadingMore } = get();
        const q = query.trim();
        if (!q || status !== "ready" || loadingMore || results.length >= total) return;

        const seq = ++requestSeq;
        set({ loadingMore: true });
        try {
          const res = await menuRepository.search(storeId, q, {
            kind,
            page: page + 1,
            pageSize: pageSize || DEFAULT_PAGE_SIZE,
          });
          if (seq !== requestSeq) {
            // A newer search owns the screen, but this abandoned loadMore
            // must not leave loadingMore stuck true forever.
            set({ loadingMore: false });
            return;
          }
          if (!res.success) {
            // Keep the loaded results on screen; the button stays available
            // to retry instead of replacing a usable list with an error.
            set({ loadingMore: false });
            return;
          }
          set((s) => {
            const seen = new Set(s.results.map((item) => item.id));
            return {
              results: [...s.results, ...res.data.items.filter((item) => !seen.has(item.id))],
              total: res.data.total ?? s.total,
              page: res.data.page ?? page + 1,
              pageSize:
                res.data.pageSize && res.data.pageSize > 0
                  ? res.data.pageSize
                  : s.pageSize > 0
                    ? s.pageSize
                    : DEFAULT_PAGE_SIZE,
              loadingMore: false,
            };
          });
        } catch {
          if (seq !== requestSeq) {
            set({ loadingMore: false });
            return;
          }
          set({ loadingMore: false });
        }
      },

      async fetchSuggestions(storeId) {
        const q = get().query.trim();
        if (q.length < 2) {
          suggestSeq += 1;
          set({ suggestions: [] });
          return;
        }
        const seq = ++suggestSeq;
        const scope = scopeOf(storeId);
        listScope = scope;
        try {
          const res = await menuRepository.suggest(storeId, q);
          // Freshness is SUGGESTION-scoped (stress sweep 2026-10-24): the
          // production search screen fires fetchSuggestions and submit in the
          // SAME debounce turn, and submit() bumps requestSeq synchronously —
          // folding requestSeq into the freshness check dropped EVERY
          // same-turn suggestion. suggestSeq + scope + query token checks
          // already enforce latest-wins for this response class.
          const stillCurrent =
            seq === suggestSeq && scope === listScope && q === get().query.trim();
          if (res.success && stillCurrent) {
            set({ suggestions: res.data });
          }
        } catch {
          if (seq === suggestSeq && q === get().query.trim()) set({ suggestions: [] });
        }
      },

      async fetchTrending(storeId) {
        const seq = ++trendingSeq;
        const scope = scopeOf(storeId);
        listScope = scope;
        try {
          const res = await menuRepository.listTrending(storeId);
          // A store switch issues a newer request; the old store's chips must
          // not replace the new store's list when they resolve last.
          if (seq !== trendingSeq || scope !== listScope) return;
          if (res.success) set({ trending: res.data });
        } catch {
          // Trending is decorative: a rejected call must not strand stale chips
          // or surface an unhandled rejection.
        }
      },

      clearRecent() {
        set({ recent: [] });
      },
      removeRecent(q) {
        set((s) => ({ recent: s.recent.filter((x) => x !== q) }));
      },

      reset() {
        requestSeq++;
        set({
          query: "",
          status: "idle",
          results: [],
          suggestions: [],
          error: undefined,
          activeKey: undefined,
          total: 0,
          page: 0,
          loadingMore: false,
          lastUrlSyncedQuery: undefined,
        });
      },
    }),
    {
      name: "burg.search",
      storage: createJSONStorage(() => {
        if (typeof window !== "undefined" && window.localStorage) return window.localStorage;
        const memoryStorage = new Map<string, string>();
        return {
          getItem: (key: string) => memoryStorage.get(key) ?? null,
          setItem: (key: string, value: string) => {
            memoryStorage.set(key, value);
          },
          removeItem: (key: string) => {
            memoryStorage.delete(key);
          },
          clear: () => {
            memoryStorage.clear();
          },
          length: memoryStorage.size,
          key: (index: number) => Array.from(memoryStorage.keys())[index] ?? null,
        } as Storage;
      }),
      partialize: (s) => ({ recent: s.recent }),
      skipHydration: true,
    },
  ),
);
