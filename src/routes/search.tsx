import { createFileRoute, useNavigate } from "@tanstack/react-router";
import * as React from "react";
import { useEffect, useRef, useState, useMemo } from "react";
import { Search as SearchIcon, X, Clock, Tag, Flame, Sparkles } from "lucide-react";
import { toast } from "sonner";

import { AppShell } from "@/shared/layouts/AppShell";
import { Text } from "@/shared/components/common/Text";
import { EmptyState } from "@/shared/components/feedback/EmptyState";
import { FailureState } from "@/shared/components/feedback/FailureState";
import { MenuSkeleton } from "@/features/menu/components/MenuSkeleton";
import { MenuProductCard } from "@/features/menu/components/MenuProductCard";
import { ProductCustomizerModal } from "@/features/menu/components/ProductCustomizerModal";

import { useStoreSelection } from "@/features/stores/state/storeStore";
import { useSearchStore, type SearchKind } from "@/features/menu/state/searchStore";
import { cartRepository, FloatingCartBar } from "@/features/cart";
import { menuRepository } from "@/features/menu/repositories/MenuRepository";
import { useHydrated } from "@/shared/hooks/useHydrated";
import type { Product } from "@/features/menu/models";
import { HapticService } from "@/core/services/haptics";
import { toUserMessage } from "@/core/errors/userMessages";
import { GST_EXCLUSIVE_PRICE_NOTE } from "@/shared/pricing/gstDisclosure";
import { cn } from "@/lib/utils";

interface SearchParamsSchema {
  q?: string;
  filter?: string;
  kind?: SearchKind;
}

// A one-letter query used to paint the whole catalogue as full product cards,
// each with a motion tree and layered images. Cap the first page; the rest is
// revealed explicitly with the existing "Load more" pattern.
const SEARCH_PAGE_SIZE = 30;

// Only filters backed by a real product field are offered. The old
// "Jain Friendly" / "High Protein" / "Spicy" chips guessed from names and
// descriptions and implied dietary guarantees the catalog never carried.
const FILTER_TAGS = [
  { id: "all", label: "All Items", icon: undefined },
  { id: "bestseller", label: "Chef Special", icon: Sparkles },
] as const;

type FilterId = (typeof FILTER_TAGS)[number]["id"];

function isFilterId(value: string | undefined): value is FilterId {
  return value !== undefined && FILTER_TAGS.some((tag) => tag.id === value);
}

// Explicit plural labels for the kind tabs — naive `+ "s"` pluralization
// produced "Categorys". Keep in sync with the kind union below.
const KIND_PLURAL_LABELS = {
  product: "Products",
  combo: "Combos",
  category: "Categories",
  offer: "Offers",
} as const;

export const Route = createFileRoute("/search")({
  validateSearch: (search: Record<string, unknown>): SearchParamsSchema => ({
    q: typeof search.q === "string" && search.q.trim() ? search.q.trim() : undefined,
    filter:
      typeof search.filter === "string" && search.filter.trim() ? search.filter.trim() : undefined,
    kind: ["all", "product", "combo", "category", "offer"].includes(search.kind as string)
      ? (search.kind as SearchKind)
      : undefined,
  }),
  head: () => ({
    meta: [
      { title: "Search — Burgonomics (100% Pure Vegetarian)" },
      {
        name: "description",
        content: "Instant search the 100% Pure Veg Burgonomics menu with diet filters.",
      },
    ],
  }),
  component: SearchPage,
});

function SearchPage() {
  const navigate = useNavigate();
  const searchParams = Route.useSearch();
  const store = useStoreSelection((s) => s.activeStore);

  const hydrated = useHydrated();

  const query = useSearchStore((s) => s.query);
  const status = useSearchStore((s) => s.status);
  const results = useSearchStore((s) => s.results);
  const suggestions = useSearchStore((s) => s.suggestions);
  const recent = useSearchStore((s) => s.recent);
  const trending = useSearchStore((s) => s.trending);
  const kind = useSearchStore((s) => s.kind);
  const error = useSearchStore((s) => s.error);
  const total = useSearchStore((s) => s.total);
  const fetchedPageSize = useSearchStore((s) => s.pageSize);
  const loadingMore = useSearchStore((s) => s.loadingMore);
  const loadMoreResults = useSearchStore((s) => s.loadMore);
  const lastUrlSyncedQuery = useSearchStore((s) => s.lastUrlSyncedQuery);
  const markUrlSynced = useSearchStore((s) => s.markUrlSynced);
  const setQuery = useSearchStore((s) => s.setQuery);
  const setKind = useSearchStore((s) => s.setKind);
  const submit = useSearchStore((s) => s.submit);
  const fetchSuggestions = useSearchStore((s) => s.fetchSuggestions);
  const fetchTrending = useSearchStore((s) => s.fetchTrending);
  const removeRecent = useSearchStore((s) => s.removeRecent);
  const clearRecent = useSearchStore((s) => s.clearRecent);

  // Active filter — unknown/deep-linked ids fall back to "all" so a removed
  // name-guess filter can never silently show every item as a "match".
  const [activeFilter, setActiveFilter] = useState<FilterId>(
    isFilterId(searchParams.filter) ? searchParams.filter : "all",
  );
  const [customizingProduct, setCustomizingProduct] = useState<Product | null>(null);
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [visiblePage, setVisiblePage] = useState({ key: "", count: SEARCH_PAGE_SIZE });

  useEffect(() => {
    useSearchStore.persist.rehydrate();
    void fetchTrending(store?.id);
  }, [store?.id, fetchTrending]);

  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // Last query the URL was synced FROM (seeded from the store so it survives
  // a remount). Recorded BEFORE every navigate that writes `q`, and when a
  // deep-linked `q` is adopted. The URL→state effect ignores a `q` equal to
  // it: that value only re-arrived because kind/filter changed, and applying
  // it would revert text typed since (whose debounce has not fired yet).
  const lastUrlSyncedQueryRef = useRef<string | undefined>(lastUrlSyncedQuery);
  const syncUrlSyncedQuery = (q: string | undefined) => {
    lastUrlSyncedQueryRef.current = q;
    markUrlSynced?.(q);
  };

  // Sync from URL search params. The URL is the single source of truth for a
  // deep link: apply every pending param FIRST, then submit once. The previous
  // ordering submitted with the pre-kind state and the debounced effect
  // submitted again 300ms later — two repository calls for one intent, two
  // recent-query writes, and a chance for the stale response to land last.
  // (`query`/`kind` are read but deliberately not depended on: this effect is
  // the URL → state direction only, and adding them would let a keystroke's
  // stale URL value revert what the user just typed.)
  useEffect(() => {
    let changed = false;
    if (searchParams.q && searchParams.q !== lastUrlSyncedQueryRef.current) {
      // A genuinely new URL query (deep link / back-forward): adopt it as the
      // new baseline, including when it already equals the typed query.
      syncUrlSyncedQuery(searchParams.q);
      if (searchParams.q !== query) {
        setQuery(searchParams.q);
        changed = true;
      }
    }
    // else: `q` is the value the URL was generated from — keep any newer
    // typed input and still apply kind/filter below.
    if (searchParams.kind && searchParams.kind !== kind) {
      setKind(searchParams.kind);
      changed = true;
    }
    if (isFilterId(searchParams.filter) && searchParams.filter !== activeFilter) {
      setActiveFilter(searchParams.filter);
    }
    if (changed) void submit(store?.id);
  }, [searchParams.q, searchParams.kind, searchParams.filter, store?.id]);

  // Debounced search (300ms) with search param sync
  useEffect(() => {
    const q = query.trim();
    if (!q) return;

    const timer = setTimeout(() => {
      void fetchSuggestions(store?.id);
      void submit(store?.id);
      syncUrlSyncedQuery(q);
      void navigate({
        to: "/search",
        search: (prev: SearchParamsSchema) => ({
          ...prev,
          q,
          filter: activeFilter !== "all" ? activeFilter : undefined,
        }),
        replace: true,
      });
    }, 300);

    return () => clearTimeout(timer);
  }, [query, store?.id, activeFilter, fetchSuggestions, submit, navigate]);

  // `submitting` used to shadow the store's own `loading` status — every path
  // that actually waits already sets it, and the extra flag could only flash a
  // skeleton over results that were already on screen (or stick forever if the
  // repository rejected before `finally`). One status drives the skeleton.
  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!query.trim()) return;
    void HapticService.impact("light");
    await submit(store?.id);
  };

  const runRecent = async (q: string) => {
    void HapticService.impact("light");
    setQuery(q);
    await submit(store?.id);
    syncUrlSyncedQuery(q);
    void navigate({
      to: "/search",
      search: (prev: SearchParamsSchema) => ({ ...prev, q }),
      replace: true,
    });
  };

  // A kind-tab tap is a new search intent in the new tab: setKind clears the
  // store's dedupe key synchronously, so submit() right after it queries the
  // new kind instead of leaving the previous tab's results on screen. The URL
  // sync effect cannot be relied on for this — by the time it runs it sees
  // kind already updated and reports "no change".
  const handleKindSelect = (k: SearchKind) => {
    void HapticService.selection();
    setKind(k);
    void navigate({
      to: "/search",
      search: (prev: SearchParamsSchema) => ({
        ...prev,
        kind: k !== "all" ? k : undefined,
      }),
      replace: true,
    });
    if (query.trim()) void submit(store?.id);
  };

  const handleFilterSelect = (filterId: FilterId) => {
    void HapticService.selection();
    setActiveFilter(filterId);
    void navigate({
      to: "/search",
      search: (prev: SearchParamsSchema) => ({
        ...prev,
        filter: filterId !== "all" ? filterId : undefined,
      }),
      replace: true,
    });
  };

  // Only metadata-backed filters remain: "Chef Special" reads the product's
  // own badges. Name/description keyword guesses were removed, not renamed —
  // they could never guarantee a dietary property.
  const filteredResults = useMemo(() => {
    if (activeFilter === "all") return results;
    return results.filter((item) =>
      item.badges?.some(
        (b) =>
          b.label.toLowerCase().includes("special") || b.label.toLowerCase().includes("bestseller"),
      ),
    );
  }, [results, activeFilter]);

  // A new query, kind, diet filter or result set is a new page sequence: derive
  // the first page from the FULL identity of that set rather than resetting in
  // an effect, so a longer revealed page can never leak into the next search.
  // Length + first id alone were not enough: two different queries could share
  // both and still paint every card of the second set.
  // Identity is the first fetched page only: pages appended by "Load more"
  // extend beyond it and must not reset the revealed count, while a replaced
  // result set (same query/kind/filter) still differs in its first page.
  const identitySize =
    typeof fetchedPageSize === "number" && fetchedPageSize > 0 ? fetchedPageSize : SEARCH_PAGE_SIZE;
  const firstPageIds = results
    .slice(0, identitySize)
    .map((item) => item.id)
    .join("\u0000");
  const pageKey = `${query.trim()}\u0000${kind}\u0000${activeFilter}\u0000${firstPageIds}`;
  const visibleCount = visiblePage.key === pageKey ? visiblePage.count : SEARCH_PAGE_SIZE;
  const visibleResults = filteredResults.slice(0, visibleCount);

  // The heading counts every server hit on the unfiltered view, not just the
  // first fetched page; client filters honestly count the loaded matches.
  const displayTotal =
    activeFilter === "all"
      ? typeof total === "number"
        ? total
        : filteredResults.length
      : filteredResults.length;
  // A client filter only sees loaded pages. If the server reported more hits,
  // the filter may still match on an unloaded page: keep Load more reachable
  // instead of claiming there are no matches after page 1.
  const hasServerMore = typeof total === "number" && total > results.length;
  const hasMoreToShow =
    visibleResults.length < displayTotal || (activeFilter !== "all" && hasServerMore);

  const handleLoadMore = () => {
    setVisiblePage({ key: pageKey, count: visibleCount + SEARCH_PAGE_SIZE });
    // Loaded matches exhausted but the server reported more: fetch the next
    // page (the expanded visible count above then reveals its items).
    if (visibleCount >= filteredResults.length) {
      void loadMoreResults?.(store?.id);
    }
  };

  const handleAdd = async (p: Product) => {
    if (!store) {
      toast.error("Choose a store first", {
        description: "Pick an outlet so we can price and prepare your order.",
      });
      return;
    }
    if (p.customizable) {
      // Search results are list projections: they carry `customizable` but not
      // the customization groups. Opening the sheet with those would let a
      // required size/modifier be skipped, so fetch the real details first —
      // the same rule the menu already follows.
      if (openingId) return;
      setOpeningId(p.id);
      try {
        const result = await menuRepository.getProduct(p.id, store.id);
        if (!result.success) {
          toast.error("Couldn't open this item", { description: toUserMessage(result) });
          return;
        }
        if (!result.data) {
          toast.error("This item isn't available at this store anymore.");
          return;
        }
        setCustomizingProduct(result.data);
      } catch {
        toast.error("Couldn't open this item. Please try again.");
      } finally {
        setOpeningId(null);
      }
      return;
    }
    const res = await cartRepository.addItem({
      storeId: store.id,
      productId: p.id,
      name: p.name,
      imageUrl: p.imageUrl,
      fallbackImageUrl: p.fallbackImageUrl,
      veg: p.veg,
      unitPrice: p.price,
      quantity: 1,
    });
    if (!res.success) {
      toast.error("Couldn't add to cart", {
        description: toUserMessage(res),
      });
      return;
    }
    // No success toast: FloatingCartBar on this page confirms the add.
    void HapticService.impact("medium");
  };

  return (
    <AppShell title="Search" backTo="/menu" showTabs showTopBar>
      <div className="mx-auto max-w-[720px] pb-32">
        {/* Sticky Search Header & Filter Bar */}
        <form
          onSubmit={handleSubmit}
          className="sticky top-[var(--top-chrome-height,calc(3.5rem+env(safe-area-inset-top,0px)))] scroll-mt-[var(--top-chrome-height,calc(3.5rem+env(safe-area-inset-top,0px)))] z-20 bg-surface/95 px-4 py-3 backdrop-blur-md border-b border-divider shadow-xs"
        >
          {/* Input Box */}
          <label className="search-field flex min-h-12 items-center gap-2 rounded-2xl border border-divider bg-bg-secondary px-4 py-2 focus-within:border-primary focus-within:bg-surface transition-colors">
            <SearchIcon className="h-5 w-5 text-text-secondary shrink-0" aria-hidden />
            <input
              ref={inputRef}
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search smashed burgers, sides, drinks…"
              aria-label="Search the menu"
              className="min-w-0 flex-1 appearance-none rounded-[inherit] bg-transparent outline-none type-body-large placeholder:text-text-placeholder scroll-mt-[var(--top-chrome-height,calc(3.5rem+env(safe-area-inset-top,0px)))]"
            />
            {query && (
              <button
                type="button"
                aria-label="Clear search query"
                onClick={() => {
                  setQuery("");
                  syncUrlSyncedQuery(undefined);
                  inputRef.current?.focus();
                  void navigate({
                    to: "/search",
                    search: (prev: SearchParamsSchema) => ({ ...prev, q: undefined }),
                    replace: true,
                  });
                }}
                className="grid h-11 w-11 shrink-0 place-items-center rounded-full text-text-secondary hover:bg-divider cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            )}
          </label>

          {/* Category Kind Tabs */}
          <div className="mt-2.5 flex items-center gap-2">
            <div
              role="group"
              aria-label="Filter search by kind"
              className="ml-auto flex gap-1 overflow-x-auto no-scrollbar"
            >
              {(["all", "product", "combo", "category", "offer"] as const).map((k) => {
                const active = kind === k;
                return (
                  <button
                    key={k}
                    type="button"
                    aria-pressed={active}
                    onClick={() => handleKindSelect(k)}
                    className={cn(
                      "min-h-11 whitespace-nowrap rounded-xl border px-3.5 py-2 text-sm font-semibold transition-colors select-none active:scale-[0.96] cursor-pointer",
                      active
                        ? "border-primary bg-primary text-primary-foreground shadow-xs"
                        : "border-divider bg-surface text-text-secondary hover:text-primary",
                    )}
                  >
                    {k === "all" ? "All" : KIND_PLURAL_LABELS[k]}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Metadata-backed filter chips */}
          <div className="mt-2.5 flex items-center gap-1.5 overflow-x-auto no-scrollbar pt-1">
            {FILTER_TAGS.map((tag) => {
              const active = activeFilter === tag.id;
              const Icon = tag.icon;
              return (
                <button
                  key={tag.id}
                  type="button"
                  onClick={() => handleFilterSelect(tag.id)}
                  className={cn(
                    "inline-flex min-h-11 items-center gap-1.5 whitespace-nowrap rounded-full border px-3.5 py-1.5 text-sm font-semibold transition-colors select-none cursor-pointer",
                    active
                      ? "border-primary bg-primary text-primary-foreground shadow-xs"
                      : "border-divider bg-surface text-text-secondary hover:border-primary/40 hover:text-text",
                  )}
                >
                  {Icon && <Icon className="h-4 w-4" aria-hidden />}
                  <span>{tag.label}</span>
                </button>
              );
            })}
          </div>
        </form>

        <div className="px-4 py-4">
          {/* Idle: recents + suggestions + trending */}
          {status === "idle" && (
            <>
              {query.trim().length >= 2 && suggestions.length > 0 && (
                <section className="mb-6" aria-labelledby="sug-heading">
                  <Text id="sug-heading" variant="titleMedium" className="mb-2 font-bold">
                    Suggestions
                  </Text>
                  <ul className="divide-y divide-divider rounded-2xl border border-divider bg-surface overflow-hidden shadow-xs">
                    {suggestions.map((s) => (
                      <li key={s.id}>
                        <button
                          type="button"
                          onClick={() => runRecent(s.label)}
                          className="flex min-h-11 w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-bg-secondary select-none active:scale-[0.99] cursor-pointer"
                        >
                          <Tag className="h-4 w-4 text-primary-text" aria-hidden />
                          <span className="type-body-large font-medium">{s.label}</span>
                          <span className="ml-auto text-sm capitalize text-text-secondary">
                            {s.kind}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              {trending.length > 0 && (
                <section className="mb-6" aria-labelledby="trending-heading">
                  <Text
                    id="trending-heading"
                    variant="titleMedium"
                    className="mb-2 inline-flex items-center gap-1.5 font-bold"
                  >
                    <Flame className="h-4 w-4 text-accent" aria-hidden /> Trending searches
                  </Text>
                  <ul className="flex flex-wrap gap-2">
                    {trending.map((t) => (
                      <li key={t.id}>
                        <button
                          type="button"
                          onClick={() => runRecent(t.label)}
                          className="inline-flex min-h-11 items-center gap-2 rounded-full border border-divider bg-surface px-4 py-2 text-sm font-semibold text-text select-none transition-colors active:scale-[0.96] hover:border-primary/40 hover:text-primary cursor-pointer shadow-xs"
                        >
                          <Tag className="h-3.5 w-3.5 text-text-secondary" aria-hidden />
                          {t.label}
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              {hydrated && recent.length > 0 && (
                <section aria-labelledby="recent-heading">
                  <div className="mb-2 flex items-center justify-between">
                    <Text id="recent-heading" variant="titleMedium" className="font-bold">
                      Recent searches
                    </Text>
                    <button
                      type="button"
                      onClick={clearRecent}
                      className="min-h-11 text-sm font-semibold text-primary-text select-none transition-opacity active:opacity-70 cursor-pointer"
                    >
                      Clear all
                    </button>
                  </div>
                  <ul className="flex flex-wrap gap-2">
                    {recent.map((q) => (
                      <li
                        key={q}
                        className="inline-flex items-center gap-1 rounded-full border border-divider bg-surface pl-4 pr-1 select-none shadow-xs"
                      >
                        <button
                          type="button"
                          onClick={() => runRecent(q)}
                          className="inline-flex min-h-11 items-center gap-2 py-2 text-sm font-medium text-text cursor-pointer"
                        >
                          <Clock className="h-3.5 w-3.5 text-text-secondary" aria-hidden />
                          {q}
                        </button>
                        <button
                          type="button"
                          aria-label={`Remove ${q}`}
                          onClick={() => removeRecent(q)}
                          className="grid h-11 w-11 place-items-center rounded-full text-text-secondary transition-transform hover:bg-bg-secondary active:scale-90 cursor-pointer"
                        >
                          <X className="h-3.5 w-3.5" aria-hidden />
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              {/* Gated on `store` like the results below: without an outlet
                  the "Choose an outlet first" state is the only empty state. */}
              {hydrated && store && recent.length === 0 && query.trim().length < 2 && (
                <EmptyState
                  title="Search the 100% Pure Veg Menu"
                  description="Find smash burgers, sides, shakes, combos, and specialty items."
                />
              )}
            </>
          )}

          {hydrated && !store && (
            <EmptyState
              title="Choose an outlet first"
              description="Search works across the menu of the outlet you order from. Pick one to see live prices and availability."
              actionLabel="Browse outlets"
              onAction={() => void navigate({ to: "/stores" })}
            />
          )}

          {/* MenuSkeleton is aria-hidden, so announce the search itself or
              screen-reader users hear nothing while results load. */}
          {store && status === "loading" && (
            <div aria-busy="true">
              <span role="status" aria-live="polite" aria-atomic="true" className="sr-only">
                Searching the menu…
              </span>
              <MenuSkeleton rows={4} />
            </div>
          )}

          {store && status === "error" && (
            <FailureState title="Search failed" message={error} onRetry={() => handleSubmit()} />
          )}

          {store && status === "empty" && (
            <EmptyState
              title="No results found"
              description={`We couldn't find anything matching "${query}". Try searching for burger, fries, or shake.`}
              actionLabel="Clear search"
              onAction={() => {
                setQuery("");
                syncUrlSyncedQuery(undefined);
                inputRef.current?.focus();
                void navigate({
                  to: "/search",
                  search: (prev: SearchParamsSchema) => ({ ...prev, q: undefined }),
                  replace: true,
                });
              }}
            />
          )}

          {store && status === "ready" && filteredResults.length > 0 && (
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-3">
                <Text variant="bodyMedium" tone="secondary" className="font-medium text-sm">
                  {displayTotal} result{displayTotal === 1 ? "" : "s"} found
                </Text>
                {activeFilter !== "all" && (
                  <span className="rounded-full bg-primary/10 px-3 py-1 text-sm font-semibold text-primary-text">
                    Filtered by: {FILTER_TAGS.find((d) => d.id === activeFilter)?.label}
                  </span>
                )}
              </div>
              {/* GST is exclusive (owner decision 2026-12-16): every ₹ price on
                  the result cards is pre-tax. Same imported sentence Menu uses. */}
              <p data-testid="search-gst-note" className="text-sm text-text-secondary">
                {GST_EXCLUSIVE_PRICE_NOTE}
              </p>
              {visibleResults.map((p) => (
                <MenuProductCard key={p.id} product={p} onAdd={handleAdd} searchQuery={query} />
              ))}
              {hasMoreToShow && (
                <div className="flex justify-center pt-2">
                  <button
                    type="button"
                    disabled={Boolean(loadingMore)}
                    onClick={handleLoadMore}
                    className="min-h-11 rounded-full border border-divider bg-surface px-6 py-2 type-label-large font-semibold text-primary-text transition-colors hover:border-primary/40 hover:bg-bg-secondary active:scale-[0.98] disabled:opacity-60"
                  >
                    {activeFilter === "all"
                      ? `Load more (${displayTotal - visibleResults.length} remaining)`
                      : hasServerMore
                        ? "Load more results"
                        : `Load more (${displayTotal - visibleResults.length} remaining)`}
                  </button>
                </div>
              )}
            </div>
          )}

          {store &&
            status === "ready" &&
            results.length > 0 &&
            filteredResults.length === 0 &&
            !hasServerMore && (
              <EmptyState
                title="No matching items for this filter"
                description="Try selecting 'All Items' or a different filter tag."
                actionLabel="Clear Filter"
                onAction={() => handleFilterSelect("all")}
              />
            )}

          {store &&
            status === "ready" &&
            filteredResults.length === 0 &&
            activeFilter !== "all" &&
            hasServerMore && (
              <div className="flex flex-col items-center gap-3 pt-4 text-center">
                <Text variant="bodyMedium" tone="secondary" className="text-sm">
                  No matches on the loaded results — more results are available.
                </Text>
                <button
                  type="button"
                  disabled={Boolean(loadingMore)}
                  onClick={handleLoadMore}
                  className="min-h-11 rounded-full border border-divider bg-surface px-6 py-2 type-label-large font-semibold text-primary-text transition-colors hover:border-primary/40 hover:bg-bg-secondary active:scale-[0.98] disabled:opacity-60"
                >
                  Load more results
                </button>
              </div>
            )}
        </div>
      </div>

      {/* Customizable Product Modal */}
      {customizingProduct && (
        <ProductCustomizerModal
          product={customizingProduct}
          isOpen={Boolean(customizingProduct)}
          onClose={() => setCustomizingProduct(null)}
        />
      )}

      {/* Floating Mini Cart Bar */}
      <FloatingCartBar />
    </AppShell>
  );
}
