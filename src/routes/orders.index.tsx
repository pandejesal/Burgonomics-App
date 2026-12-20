import * as React from "react";
import { createFileRoute, useNavigate, Link } from "@tanstack/react-router";
import { Search, WifiOff, RefreshCw, ShoppingBag, ArrowRight, UtensilsCrossed } from "lucide-react";
import { toast } from "sonner";

import { ProtectedRoute } from "@/features/auth/components/ProtectedRoute";
import { useAuthStore } from "@/features/auth/state/authStore";
import { AppShell } from "@/shared/layouts/AppShell";
import { Skeleton } from "@/shared/components/feedback/Skeleton";
import { EmptyState } from "@/shared/components/feedback/EmptyState";
import { useHydrated } from "@/shared/hooks/useHydrated";
import { selectObservedOffline, useAppConfig } from "@/core/state/appConfigStore";
import { toUserMessage } from "@/core/errors/userMessages";

import {
  orderRepository,
  OrderHistoryCard,
  type Order,
  type OrderHistoryBucket,
  type OrderSortKey,
} from "@/features/orders";

export const Route = createFileRoute("/orders/")({
  head: () => ({
    meta: [
      { title: "Orders — Burgonomics" },
      { name: "description", content: "All your past and active orders, ready to reorder." },
    ],
  }),
  component: OrderHistoryPage,
});

const BUCKETS: Array<{ id: OrderHistoryBucket; label: string }> = [
  { id: "ongoing", label: "Active Orders" },
  { id: "past", label: "Past Feasts" },
  { id: "cancelled", label: "Cancelled" },
];

const PAGE_SIZE = 10;

function OrderHistoryPage() {
  const navigate = useNavigate();
  const hydrated = useHydrated();
  // Observed-offline only — the raw flag is false during an unconfirmed
  // native cold start, which must not claim "You're offline".
  const observedOffline = useAppConfig(selectObservedOffline);
  const reconnectEpoch = useAppConfig((s) => s.reconnectEpoch);
  // The list belongs to one account: read the identity the same way the
  // sibling order routes do, and reset/fence on a uid switch.
  const uid = useAuthStore((s) => s.user?.id ?? null);

  const [bucket, setBucket] = React.useState<OrderHistoryBucket>("ongoing");
  // L1: no sort control is rendered, so the list order is fixed. Keep the key
  // as a constant instead of a dead setter/SORTS list that implies a feature
  // the UI never offers.
  const sort: OrderSortKey = "recent";
  const [searchInput, setSearchInput] = React.useState("");
  const [search, setSearch] = React.useState("");
  const [orders, setOrders] = React.useState<Order[]>([]);
  const [page, setPage] = React.useState(1);
  const [hasMore, setHasMore] = React.useState(false);
  const [loading, setLoading] = React.useState(true);
  const [loadingMore, setLoadingMore] = React.useState(false);
  // Polite announcement for screen-reader users when a page appends: the
  // Load More button changes/vanishes on success, so without this the
  // newly loaded orders arrive silently.
  const [loadMoreAnnouncement, setLoadMoreAnnouncement] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  // A6-c11 item 4: the server read failed but cached rows are shown. This is a
  // NOTICE, not the error state — the list above it is still usable.
  const [refreshDegraded, setRefreshDegraded] = React.useState(false);

  // Local list state is stamped with the identity that produced it. An
  // in-place account switch on a shared device drops the previous account's
  // rows, pagination, error and notices in the SAME render that observes it,
  // before any effect can run; the load effect below then repopulates
  // everything for the new identity. Requests additionally capture the uid
  // they started under (isCurrentRequest), so a late answer for the previous
  // account can never write the new account's list.
  const [scopeUid, setScopeUid] = React.useState(uid);
  // Ownership token for pagination (same idea as searchStore's loadMoreSeq).
  // Bumped by every loadMore start and by a committed identity change, so an
  // abandoned request can neither append rows nor clear `loadingMore` once a
  // newer request owns the button.
  const loadMoreSeq = React.useRef(0);
  if (scopeUid !== uid) {
    setScopeUid(uid);
    setOrders([]);
    setPage(1);
    setHasMore(false);
    setLoading(true);
    setLoadingMore(false);
    setLoadMoreAnnouncement("");
    setError(null);
    setRefreshDegraded(false);
  }
  // The uid reset above invalidates in-flight pagination from the previous
  // account. Bump after the reset render commits (a ref write does not belong
  // in render); until this runs, loadMore's own uid checks already fence the
  // abandoned request, so no stale page can append or clear the flag.
  React.useEffect(() => {
    loadMoreSeq.current += 1;
  }, [uid]);

  // Debounce search input
  React.useEffect(() => {
    const t = setTimeout(() => setSearch(searchInput.trim()), 250);
    return () => clearTimeout(t);
  }, [searchInput]);

  // CUST-F1: one monotonic token covers every list read. A response may only
  // write state while it is still the newest request. Without this, a slow
  // refresh (or pagination append) started under one tab could land AFTER a
  // newer tab's response and paint the wrong rows / wrong pagination state —
  // the per-effect `cancelled` flag cannot see across these entry points.
  const requestGeneration = React.useRef(0);
  // Generation of the most recently STARTED list/refresh request. A bare
  // invalidation bump is not a start and does not supersede it by itself —
  // see isCurrentRequest below (type-then-revert must not discard it).
  const latestStartedGeneration = React.useRef(0);
  // Set by a bucket click until the filtering effect starts its replacement
  // request. This preserves the pre-effect invalidation window for bucket
  // switches (filterRef may still lag one commit), without letting bare
  // search-input bumps discard a request whose filters still match.
  const awaitingBucketRequest = React.useRef(false);
  const isMounted = React.useRef(true);
  // Latest filter snapshot for cross-path validity checks (loadMore). Assigned
  // in an effect (not during render) — loadMore fires from post-commit events.
  const filterRef = React.useRef({ bucket, search });
  React.useEffect(() => {
    filterRef.current = { bucket, search };
  }, [bucket, search]);
  React.useEffect(() => {
    isMounted.current = true;
    return () => {
      isMounted.current = false;
    };
  }, []);
  // Page-1 reads are current only while they are the newest STARTED request
  // and were issued for the filters still committed. A bare invalidation
  // bump (search typing, pre-effect bucket click) starts no request: if the
  // input is typed then reverted to the committed search, that bump must not
  // discard the only in-flight response — doing so cleared `loading` onto
  // the initial empty rows and falsely rendered the empty state. A newer
  // started request (or a committed filter change the snapshot no longer
  // matches) still supersedes it, and superseded responses never touch rows.
  const isCurrentRequest = React.useCallback(
    (
      gen: number,
      requestedUid: string | null,
      requestedBucket: OrderHistoryBucket,
      requestedSearch: string,
    ) => {
      return (
        isMounted.current &&
        // Identity is read from the store at RESOLUTION time: a promise
        // continuation can run after the switch render but before its
        // effects, so the uid captured when the request started is compared
        // against the CURRENT account, not the closure's render.
        requestedUid === (useAuthStore.getState().user?.id ?? null) &&
        !awaitingBucketRequest.current &&
        gen === latestStartedGeneration.current &&
        requestedBucket === filterRef.current.bucket &&
        requestedSearch === filterRef.current.search
      );
    },
    [],
  );

  // Clear `loading` only for the newest started request whose filters are
  // still committed. A superseded request must not clear it — that would
  // drop the skeleton onto the previous bucket's rows mid-load, or onto
  // empty rows when no replacement will ever start (type-then-revert).
  const clearLoadingForFinishedRequest = React.useCallback(
    (
      gen: number,
      requestedUid: string | null,
      requestedBucket: OrderHistoryBucket,
      requestedSearch: string,
    ) => {
      if (!isMounted.current) return;
      if (
        requestedUid === (useAuthStore.getState().user?.id ?? null) &&
        !awaitingBucketRequest.current &&
        gen === latestStartedGeneration.current &&
        requestedBucket === filterRef.current.bucket &&
        requestedSearch === filterRef.current.search
      ) {
        setLoading(false);
      }
    },
    [],
  );

  const applyListResult = React.useCallback(
    (res: Awaited<ReturnType<typeof orderRepository.listOrders>>, origin: "list" | "refresh") => {
      if (res.success) {
        setOrders(res.data.items);
        setHasMore(res.data.hasMore);
        setPage(1);
        setLoadMoreAnnouncement("");
        setError(null);
        // A degraded answer is cache-served: keep the rows, say "couldn't
        // refresh" quietly, and never blank the list.
        setRefreshDegraded(res.data.degraded === true);
      } else {
        // Failure branch is typed raw-capable (OrderRepository) — log + map,
        // keeping the original per-path log tag for triage.
        console.error(`[orders] ${origin} failed:`, res.error);
        setError(toUserMessage(res));
        setRefreshDegraded(false);
      }
    },
    [],
  );

  // Load whenever any filter changes
  React.useEffect(() => {
    if (!hydrated) return;
    let cancelled = false;
    // The identity this request is issued under; a response may only write
    // while it is still the signed-in account (see isCurrentRequest).
    const requestedUid = uid;
    const gen = ++requestGeneration.current;
    latestStartedGeneration.current = gen;
    awaitingBucketRequest.current = false;
    setLoading(true);
    setError(null);
    void orderRepository
      .listOrders({ bucket, sort, search, page: 1, pageSize: PAGE_SIZE })
      .then((res) => {
        if (cancelled || !isCurrentRequest(gen, requestedUid, bucket, search)) return;
        applyListResult(res, "list");
      })
      .catch((err) => {
        // A thrown rejection must end the skeleton and offer a retry (P1-8:
        // raw text is dropped to the generic copy), never spin forever.
        if (cancelled || !isCurrentRequest(gen, requestedUid, bucket, search)) return;
        console.error("[orders] list exception:", err);
        setError(toUserMessage(err));
      })
      .finally(() => {
        clearLoadingForFinishedRequest(gen, requestedUid, bucket, search);
      });
    return () => {
      cancelled = true;
    };
  }, [
    hydrated,
    uid,
    bucket,
    sort,
    search,
    applyListResult,
    isCurrentRequest,
    clearLoadingForFinishedRequest,
    // Refetch page 1 after a genuine reconnect (epoch bump).
    reconnectEpoch,
  ]);

  const loadMore = React.useCallback(async () => {
    if (loadingMore || !hasMore) return;
    // The response must still be the newest intent AND the filter must be
    // unchanged from click to resolution. Generation closes the ABA window
    // (load more -> switch tab -> switch back: the first visit's page 2 must
    // never land on the second visit's fresh page 1) and refresh-during-
    // loadMore; the filter snapshot refuses cross-bucket/search appends.
    const requestedUid = uid;
    const requestedBucket = bucket;
    const requestedSearch = search;
    const requestedPage = page + 1;
    const gen = requestGeneration.current;
    // Ownership token: only the newest loadMore may append or clear the
    // loading flag. Without it, an abandoned loadMore from a previous
    // account could settle after a newer one started and re-enable the
    // button, letting a third click fire an overlapping page request from a
    // stale closure (duplicate rows under duplicate keys).
    const seq = ++loadMoreSeq.current;
    const stillRelevant = () =>
      isMounted.current &&
      seq === loadMoreSeq.current &&
      requestedUid === (useAuthStore.getState().user?.id ?? null) &&
      gen === requestGeneration.current &&
      requestedBucket === filterRef.current.bucket &&
      requestedSearch === filterRef.current.search;
    setLoadingMore(true);
    try {
      const res = await orderRepository.listOrders({
        bucket: requestedBucket,
        sort,
        search: requestedSearch,
        page: requestedPage,
        pageSize: PAGE_SIZE,
      });
      if (!stillRelevant()) return;
      if (res.success) {
        if (res.data.page !== requestedPage) {
          // OrderRepository's empty-page local fallback echoes page 1 with the
          // whole remaining list; appending it to a later page would duplicate
          // rows. Fail-closed on pagination too: a re-armed button here would
          // silently no-op on every further tap, so pagination ends instead
          // (repository owner: features/orders — the echo itself may be worth
          // strengthening there; this guard stays client-side).
          console.error("[orders] load more page mismatch:", {
            requestedPage,
            served: res.data.page,
          });
          setHasMore(false);
          return;
        }
        // Offset pagination can overlap pages when orders change between
        // requests (a new order lands, one leaves the bucket): appending
        // blindly would render the same order twice under duplicate keys.
        const seenIds = new Set(orders.map((order) => order.id));
        const freshItems = res.data.items.filter((item) => {
          if (seenIds.has(item.id)) return false;
          seenIds.add(item.id);
          return true;
        });
        setOrders([...orders, ...freshItems]);
        setHasMore(res.data.hasMore);
        setPage(requestedPage);
        setLoadMoreAnnouncement(
          freshItems.length > 0
            ? `${freshItems.length} more order${freshItems.length === 1 ? "" : "s"} loaded.`
            : "",
        );
      } else {
        console.error("[orders] load more failed:", res.error);
        toast.error("Couldn't load older feasts", { description: toUserMessage(res) });
      }
    } catch (err) {
      // Never a silent no-op: the customer tapped the control and must get
      // feedback (raw text stays out of the toast — P1-8). But only for the
      // context the customer is still looking at — an abandoned request that
      // rejects after a tab switch must not toast against the new bucket.
      if (!stillRelevant()) return;
      console.error("[orders] load more exception:", err);
      toast.error("Couldn't load older feasts", { description: toUserMessage(err) });
    } finally {
      // Only the newest loadMore owns the flag (and only while its account
      // is still signed in): a stale request settling after a newer start or
      // after the uid reset must leave the button disabled for the pending
      // request.
      if (
        isMounted.current &&
        seq === loadMoreSeq.current &&
        requestedUid === (useAuthStore.getState().user?.id ?? null)
      ) {
        setLoadingMore(false);
      }
    }
  }, [loadingMore, hasMore, uid, bucket, search, page, sort, orders]);

  const handleRefresh = React.useCallback(() => {
    const requestedUid = uid;
    const gen = ++requestGeneration.current;
    latestStartedGeneration.current = gen;
    awaitingBucketRequest.current = false;
    setLoading(true);
    void orderRepository
      // Explicit user intent: bypass the once-per-session history cache and
      // the failure cooldown. Without this the spinner ran but the same
      // cached answer was re-rendered.
      .listOrders({ bucket, sort, search, page: 1, pageSize: PAGE_SIZE, forceRefresh: true })
      .then((res) => {
        if (!isCurrentRequest(gen, requestedUid, bucket, search)) return;
        applyListResult(res, "refresh");
      })
      .catch((err) => {
        if (!isCurrentRequest(gen, requestedUid, bucket, search)) return;
        console.error("[orders] refresh exception:", err);
        setError(toUserMessage(err));
      })
      .finally(() => {
        clearLoadingForFinishedRequest(gen, requestedUid, bucket, search);
      });
  }, [
    uid,
    bucket,
    sort,
    search,
    applyListResult,
    isCurrentRequest,
    clearLoadingForFinishedRequest,
  ]);

  return (
    <ProtectedRoute>
      <AppShell
        title="Your Orders"
        showTabs
        showTopBar
        rightSlot={
          <button
            type="button"
            aria-label="Refresh orders"
            onClick={handleRefresh}
            className="flex h-11 w-11 items-center justify-center rounded-full text-text-primary hover:bg-bg-secondary cursor-pointer"
          >
            <RefreshCw className={`h-4.5 w-4.5 ${loading ? "animate-spin" : ""}`} aria-hidden />
          </button>
        }
      >
        <div className="mx-auto max-w-[540px] space-y-5 px-4 pb-24 pt-4">
          {/* Offline Banner — observed offline only */}
          {observedOffline && (
            <div className="flex items-center gap-2.5 rounded-2xl border border-warning/30 bg-warning/10 p-4 text-sm font-medium text-warning">
              <WifiOff className="h-4 w-4 shrink-0" aria-hidden />
              <span>You're offline. Displaying cached orders.</span>
            </div>
          )}

          {/* A6-c11 item 4: the refresh failed but these rows are real. Never
              replace a usable list with the empty-error state. */}
          {refreshDegraded && !observedOffline && (
            <div
              role="status"
              className="flex items-center justify-between gap-3 rounded-2xl border border-divider bg-bg-secondary p-3.5 text-sm font-medium text-text-secondary"
            >
              <span>Couldn&apos;t refresh your orders. Showing the ones already loaded.</span>
              <button
                type="button"
                onClick={handleRefresh}
                className="min-h-11 shrink-0 font-semibold text-primary-text underline-offset-2 hover:underline"
              >
                Retry
              </button>
            </div>
          )}

          {/* Search Bar */}
          <div className="relative">
            <Search
              className="absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-text-secondary"
              aria-hidden
            />
            <input
              type="text"
              value={searchInput}
              onChange={(e) => {
                // Invalidate in-flight pagination the moment the customer
                // types. Page-1 reads use the snapshot guard in
                // isCurrentRequest, so reverting to the committed search
                // revives (never discards) the only in-flight response.
                if (e.target.value.trim() !== search) {
                  requestGeneration.current += 1;
                }
                setSearchInput(e.target.value);
              }}
              placeholder="Search by Order # or item name…"
              aria-label="Search orders"
              className="min-h-11 w-full rounded-2xl border border-divider bg-surface py-2.5 pl-10 pr-4 text-base font-medium text-text placeholder:text-text-secondary focus:border-primary focus:outline-none"
            />
          </div>

          {/* Segmented Filter Tabs */}
          <div className="flex items-center gap-1.5 rounded-2xl border border-divider bg-bg-secondary p-1.5">
            {BUCKETS.map((b) => (
              <button
                key={b.id}
                type="button"
                onClick={() => {
                  // Same pre-effect invalidation as the search setter above,
                  // but re-tapping the active tab changes nothing and starts
                  // no replacement request — don't bump for a no-op.
                  if (b.id === bucket) return;
                  requestGeneration.current += 1;
                  awaitingBucketRequest.current = true;
                  setBucket(b.id);
                }}
                aria-pressed={bucket === b.id}
                className={`min-h-11 flex-1 rounded-xl px-3 py-2 text-center text-sm font-semibold transition-colors cursor-pointer ${
                  bucket === b.id
                    ? "bg-primary text-primary-foreground shadow-xs"
                    : "text-text-secondary hover:text-text"
                }`}
              >
                {b.label}
              </button>
            ))}
          </div>

          {/* Orders Stream List */}
          {loading ? (
            <div className="space-y-4 pt-2">
              <Skeleton className="h-44 w-full rounded-3xl" />
              <Skeleton className="h-44 w-full rounded-3xl" />
              <Skeleton className="h-44 w-full rounded-3xl" />
            </div>
          ) : error ? (
            // role="alert": EmptyState renders role="status" (polite), so a
            // load failure would sit silently until the user happens to
            // navigate to it. An error must interrupt assertively.
            <div role="alert">
              <EmptyState
                title="Failed to load orders"
                description={error}
                actionLabel="Try Again"
                onAction={handleRefresh}
              />
            </div>
          ) : orders.length === 0 ? (
            <div className="space-y-4 rounded-3xl border border-dashed border-divider bg-surface p-8 text-center">
              <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-full border border-primary/25 bg-primary/10 text-primary-text">
                <ShoppingBag className="h-8 w-8" aria-hidden />
              </div>
              <div className="space-y-1">
                <h3 className="type-title-large text-text">
                  {search.trim()
                    ? "No orders match your search"
                    : bucket === "cancelled"
                      ? "No cancelled orders"
                      : bucket === "ongoing"
                        ? "No active orders"
                        : "No past orders yet"}
                </h3>
                <p className="text-sm leading-relaxed text-text-secondary">
                  {search.trim()
                    ? `Nothing matches "${search}". Try a different order number or dish.`
                    : bucket === "cancelled"
                      ? "Orders you cancel will appear here."
                      : bucket === "ongoing"
                        ? "You don't have any active orders cooking right now."
                        : "Your completed orders will appear here."}
                </p>
              </div>

              <div className="flex flex-wrap items-center justify-center gap-3">
                {/* Search-no-results recovery: "Browse the menu" alone leaves
                    the dead filter applied on return, so the list stays
                    empty. Clearing both the input and the committed search
                    (not just waiting out the debounce) reloads unfiltered. */}
                {search.trim() && (
                  <button
                    type="button"
                    onClick={() => {
                      setSearchInput("");
                      setSearch("");
                    }}
                    className="inline-flex min-h-11 cursor-pointer items-center justify-center rounded-2xl border border-divider bg-surface px-5 py-2.5 text-sm font-semibold text-text transition-colors hover:bg-bg-secondary"
                  >
                    Clear search
                  </button>
                )}
                <Link
                  to="/menu"
                  className="inline-flex min-h-11 items-center justify-center gap-2 rounded-2xl bg-primary px-5 py-2.5 text-sm font-semibold text-primary-foreground shadow-md transition-colors hover:bg-primary-hover active:scale-95"
                >
                  <span>Browse the menu</span>
                  <ArrowRight className="h-4 w-4" aria-hidden />
                </Link>
              </div>
            </div>
          ) : (
            <div className="space-y-4 pt-1">
              {orders.map((order) => (
                <OrderHistoryCard key={order.id} order={order} />
              ))}

              <span role="status" aria-live="polite" aria-atomic="true" className="sr-only">
                {loadMoreAnnouncement}
              </span>

              {hasMore && (
                <div className="pt-2 text-center">
                  <button
                    type="button"
                    disabled={loadingMore}
                    onClick={() => void loadMore()}
                    className="min-h-11 rounded-xl border border-divider bg-surface px-6 py-2 text-sm font-semibold text-text transition-colors hover:bg-bg-secondary disabled:opacity-50 cursor-pointer"
                  >
                    {loadingMore ? "Loading more…" : "Load Older Feasts"}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </AppShell>
    </ProtectedRoute>
  );
}
