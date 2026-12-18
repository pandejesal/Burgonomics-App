import * as React from "react";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { RefreshCw, ShoppingBag } from "lucide-react";
import { toast } from "sonner";

import { AppShell } from "@/shared/layouts/AppShell";
import { Text } from "@/shared/components/common/Text";
import { FailureState } from "@/shared/components/feedback/FailureState";
import { Skeleton } from "@/shared/components/feedback/Skeleton";

import { cn } from "@/lib/utils";
import type { ApiFailure } from "@/core/network/http";
import { toUserMessage } from "@/core/errors/userMessages";

import {
  useOffersStore,
  OfferListCard,
  CouponCard,
  BOGOBanner,
  CouponInput,
  OfferTermsSheet,
  type OffersFailure,
} from "@/features/offers";
import type { Offer, OfferType } from "@/features/offers/models";
import { useStoreSelection } from "@/features/stores/state/storeStore";
import { useCartStore, selectHasItems, cartRepository } from "@/features/cart";

/**
 * SCR — Offers.
 *
 * 100% repository-driven. This screen NEVER authors an offer: it
 * requests them from `OfferRepository`, which calls the live coupon
 * endpoints (`GET /coupons/available`, `POST /coupons/quote`) through the
 * backend, and renders whatever comes back grouped by `type`.
 * Sections only appear when the repository returns at least one item.
 */
export const Route = createFileRoute("/offers")({
  head: () => ({
    meta: [
      { title: "Offers — Burgonomics" },
      {
        name: "description",
        content: "Coupons, combos, and limited-time promos.",
      },
    ],
  }),
  component: OffersPage,
});

const SECTION_ORDER: Array<{
  key: "active" | OfferType;
  title: string;
  match: (o: Offer) => boolean;
}> = [
  {
    key: "automatic",
    title: "Automatic discounts",
    match: (o) => o.automatic,
  },
  {
    key: "coupon",
    title: "Coupon codes",
    match: (o) => !o.automatic && !!o.code,
  },
  {
    key: "combo",
    title: "Combo offers",
    match: (o) => o.type === "combo",
  },
  {
    key: "delivery",
    title: "Delivery offers",
    match: (o) => o.type === "delivery",
  },
  {
    key: "takeaway",
    title: "Takeaway offers",
    match: (o) => o.type === "takeaway",
  },
  {
    key: "dinein",
    title: "Dine-in offers",
    match: (o) => o.type === "dinein",
  },
  {
    key: "store",
    title: "Store-specific offers",
    match: (o) => o.type === "store",
  },
  {
    key: "first_order",
    title: "First-order rewards",
    match: (o) => o.type === "first_order",
  },
  {
    key: "festival",
    title: "Festival specials",
    match: (o) => o.type === "festival",
  },
  {
    key: "limited_time",
    title: "Limited time",
    match: (o) => o.type === "limited_time",
  },
];

/**
 * P1-13/P1-14: promo failures arrive in two flavours. `offersService` returns
 * copy written for customers — including the dynamic parts (the quoted code,
 * the ₹ shortfall to unlock a minimum) that generic text would lose — while
 * `CartRepository`'s catch wraps raw exception text ("fetch failed") in
 * `PRICING_CALCULATION_ERROR`. Only the curated codes below may pass through
 * verbatim; everything else goes through the shared mapper, so raw exception
 * text can never reach the toast or the coupon field.
 */
const CURATED_PROMO_CODES = new Set([
  "INVALID_CODE",
  "COUPON_NOT_FOUND",
  "COUPON_INACTIVE",
  "COUPON_EXPIRED",
  "MIN_ORDER_NOT_MET",
  // F1 (staging 2026-11-21, Test 8): the coupon would take nothing off. The
  // server's own sentence must reach the customer instead of a generic error.
  "COUPON_NO_DISCOUNT",
  "COUPON_USAGE_UNAVAILABLE",
  "OFFER_INELIGIBLE",
  "OFFER_NOT_FOUND",
  "OFFER_ERROR",
]);

/** Expired by server status or a past `expiresAt`; invalid dates are not expired (server stays authority). */
export function isExpiredOffer(offer: Offer, nowMs: number = Date.now()): boolean {
  if (offer.status === "expired") return true;
  if (!offer.expiresAt) return false;
  const ts = Date.parse(offer.expiresAt);
  return !Number.isNaN(ts) && ts <= nowMs;
}

export type OfferSection = { key: string; title: string; items: Offer[] };

/** Groups live (non-expired) offers in SECTION_ORDER, claiming each id once. */
export function buildOfferSections(offers: Offer[], nowMs: number = Date.now()): OfferSection[] {
  const live = offers.filter((o) => !isExpiredOffer(o, nowMs));
  const claimed = new Set<string>();
  const result: OfferSection[] = [];
  for (const s of SECTION_ORDER) {
    const items = live.filter((o) => !claimed.has(o.id) && s.match(o));
    if (items.length === 0) continue;
    items.forEach((o) => claimed.add(o.id));
    result.push({ key: s.key, title: s.title, items });
  }
  const rest = live.filter((o) => !claimed.has(o.id));
  if (rest.length > 0) result.push({ key: "other", title: "Other offers", items: rest });
  return result;
}

export function selectVisibleSections(
  sections: OfferSection[],
  activeFilter: string,
): OfferSection[] {
  return activeFilter === "all" ? sections : sections.filter((s) => s.key === activeFilter);
}

/**
 * A stored filter can outlive its section (refresh/expiry removes the
 * section and its chip). Falling back to "all" keeps exactly one chip
 * pressed (`aria-pressed`) instead of stranding the user on a filter
 * no control represents.
 */
export function resolveActiveFilter(sections: OfferSection[], activeFilter: string): string {
  if (activeFilter === "all") return "all";
  return sections.some((s) => s.key === activeFilter) ? activeFilter : "all";
}

/** Empty state for a stale filter (or when every offer has expired): never a blank list. */
export function OffersFilteredEmpty({ onShowAll }: { onShowAll?: () => void }) {
  return (
    <div
      role="status"
      className="space-y-3 rounded-[var(--radius-medium)] border border-divider bg-bg-secondary p-4 text-center"
    >
      <Text variant="bodyMedium" tone="secondary">
        No offers to show right now.
      </Text>
      {onShowAll && (
        <button
          type="button"
          onClick={onShowAll}
          className="min-h-11 rounded-full border border-divider bg-surface px-4 py-2 type-label-large font-semibold text-primary-text hover:text-primary"
        >
          Show all offers
        </button>
      )}
    </div>
  );
}

/**
 * W12-R6-F3: `GET /coupons/available` is capped by the server
 * (COUPON_LIST_LIMIT) and answers `truncated: true` when more coupons exist
 * than it could list. Rendering the capped page as the complete set hid
 * redeemable offers, so the screen states plainly that the list is partial.
 */
export function OffersTruncatedNotice({ count }: { count: number }) {
  return (
    <div
      role="status"
      className="rounded-[var(--radius-medium)] border border-divider bg-bg-secondary p-3 text-center"
    >
      <Text variant="caption" tone="secondary">
        Showing first {count} offers. Some offers aren&apos;t listed here.
      </Text>
    </div>
  );
}

/**
 * Route-level failure UI (W6-R1-F3). The store now keeps the failure's code,
 * retryability and auth requirement, so this screen never offers "Try again"
 * for a refusal retrying cannot fix, and points an expired session at sign-in.
 */
export function OffersFailureState({
  failure,
  onRetry,
}: {
  failure: OffersFailure | null;
  onRetry?: () => void;
}) {
  if (!failure) return null;

  if (failure.requiresAuth) {
    return (
      <div
        role="alert"
        className="space-y-3 rounded-[var(--radius-medium)] border border-divider bg-bg-secondary p-4 text-center"
      >
        <Text variant="titleMedium">Sign in to see offers</Text>
        <Text variant="bodyMedium" tone="secondary">
          {failure.message}
        </Text>
        <a
          href="/auth/login?redirect=%2Foffers"
          className="inline-flex min-h-11 items-center justify-center rounded-full bg-primary px-5 py-2 type-label-large font-semibold text-primary-foreground hover:bg-primary-hover"
        >
          Sign in
        </a>
      </div>
    );
  }

  return (
    <FailureState
      kind={failure.code === "OFFLINE" ? "OFFLINE" : "UNKNOWN"}
      title="We couldn't load offers"
      message={failure.message}
      onRetry={failure.retryable ? onRetry : undefined}
    />
  );
}

function promoFailureMessage(res: ApiFailure): string {
  if (CURATED_PROMO_CODES.has(res.error.code)) return res.error.message;
  console.error("[offers] promo apply failed:", res.error);
  return toUserMessage(res);
}

function OffersPage() {
  const navigate = useNavigate();

  const storeId = useStoreSelection((s) => s.activeStore?.id);
  const fulfillment = useStoreSelection((s) => s.fulfillment);

  const status = useOffersStore((s) => s.status);
  const offers = useOffersStore((s) => s.offers);
  const truncated = useOffersStore((s) => s.truncated);
  const fetchedAt = useOffersStore((s) => s.fetchedAt);
  const failure = useOffersStore((s) => s.failure);
  const load = useOffersStore((s) => s.load);

  // Expiry is time-based: without a ticking clock, an offer that expires
  // while this page stays open remains applyable until the next fetch.
  const [nowMs, setNowMs] = React.useState(() => Date.now());
  React.useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  // The signature 1+1 banner is an offer like any other: it may only appear
  // when the repository is actually serving that coupon. Rendering it
  // unconditionally promised a free burger the cart might refuse.
  const bogoOffer = React.useMemo(
    () =>
      offers.find(
        (offer) =>
          (offer.code ?? "").toUpperCase() === "BURGERBOGO" && !isExpiredOffer(offer, nowMs),
      ),
    [offers, nowMs],
  );

  const promo = useCartStore((s) => s.promo);
  const hasItems = useCartStore(selectHasItems);

  const [activeFilter, setActiveFilter] = React.useState("all");
  const [termsOffer, setTermsOffer] = React.useState<Offer | null>(null);
  const [termsOpen, setTermsOpen] = React.useState(false);
  const [busyId, setBusyId] = React.useState<string | null>(null);
  const [coupon, setCoupon] = React.useState<{
    busy: boolean;
    error: string | null;
    success: string | null;
  }>({ busy: false, error: null, success: null });

  // Initial + context-aware load. Never cached longer than the repo TTL.
  React.useEffect(() => {
    void load({ storeId, fulfillment: fulfillment ?? undefined });
  }, [storeId, fulfillment, load]);

  const onRefresh = () => load({ storeId, fulfillment: fulfillment ?? undefined }, { force: true });

  const openTerms = (offer: Offer) => {
    setTermsOffer(offer);
    setTermsOpen(true);
  };

  const applyOffer = async (offer: Offer) => {
    if (!hasItems) {
      toast.error("Add items to your cart before applying an offer.");
      return;
    }
    setBusyId(offer.id);
    try {
      const res = await cartRepository.applyPromo({ offerId: offer.id });
      if (!res.success) {
        toast.error(promoFailureMessage(res));
        return;
      }
      toast.success(res.data.savingsLabel ?? `${offer.title} applied.`, { duration: 2500 });
    } finally {
      setBusyId(null);
    }
  };

  const removeOffer = async () => {
    setBusyId(promo?.offerId ?? "current");
    try {
      await cartRepository.removePromo();
      toast("Offer removed", { duration: 2000 });
    } finally {
      setBusyId(null);
    }
  };

  const submitCoupon = async (code: string) => {
    if (!hasItems) {
      setCoupon({
        busy: false,
        error: "Add items to your cart before applying a coupon.",
        success: null,
      });
      return;
    }
    setCoupon({ busy: true, error: null, success: null });
    try {
      // C8 (session 20261129): ONE server quote, through the cart repository,
      // which sends the real cart lines. The old line-less pre-validation was
      // refused locally with CART_EMPTY, so no manual code could ever apply here.
      const applied = await cartRepository.applyPromo({ code });
      if (!applied.success) {
        setCoupon({ busy: false, error: promoFailureMessage(applied), success: null });
        return;
      }
      setCoupon({
        busy: false,
        error: null,
        success: applied.data.savingsLabel ?? `${applied.data.description ?? code} applied.`,
      });
    } catch {
      setCoupon({
        busy: false,
        error: "Could not apply the coupon. Please try again.",
        success: null,
      });
    }
  };

  const sections = React.useMemo(() => buildOfferSections(offers, nowMs), [offers, nowMs]);

  const effectiveFilter = resolveActiveFilter(sections, activeFilter);

  const visibleSections = React.useMemo(
    () => selectVisibleSections(sections, effectiveFilter),
    [sections, effectiveFilter],
  );

  const chipFilters = React.useMemo(
    () => [{ key: "all", label: "All" }, ...sections.map((s) => ({ key: s.key, label: s.title }))],
    [sections],
  );

  const lastUpdated = fetchedAt
    ? new Date(fetchedAt).toLocaleTimeString(undefined, {
        hour: "numeric",
        minute: "2-digit",
      })
    : null;

  return (
    <AppShell
      title="Offers"
      showTabs
      showTopBar
      rightSlot={
        <button
          type="button"
          onClick={() => void onRefresh()}
          aria-label="Refresh offers"
          className="grid h-11 w-11 place-items-center rounded-full text-text-secondary hover:bg-bg-secondary"
        >
          <RefreshCw
            className={
              status === "refreshing" || status === "loading" ? "h-5 w-5 animate-spin" : "h-5 w-5"
            }
            aria-hidden
          />
        </button>
      }
    >
      <div className="mx-auto max-w-[560px] space-y-4 px-4 py-4">
        {/* Sticky type filter chips */}
        <div className="sticky top-[var(--top-chrome-height,calc(3.5rem+env(safe-area-inset-top,0px)))] z-20 -mx-4 border-b border-divider bg-surface/95 px-4 py-2 backdrop-blur-md">
          <div
            role="group"
            aria-label="Filter offers by type"
            className="flex gap-2 overflow-x-auto no-scrollbar"
          >
            {chipFilters.map((f) => {
              const active = effectiveFilter === f.key;
              return (
                <button
                  key={f.key}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setActiveFilter(f.key)}
                  className={cn(
                    "min-h-11 whitespace-nowrap rounded-full px-3.5 py-1.5 type-caption font-semibold transition-all select-none active:scale-[0.96]",
                    active
                      ? "bg-primary text-primary-foreground shadow-sm"
                      : "border border-divider bg-surface text-text-secondary hover:text-primary",
                  )}
                >
                  {f.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Applied offer summary */}
        {promo && (
          <section
            aria-label="Currently applied offer"
            className="rounded-[var(--radius-large)] border border-success/40 bg-success/5 p-3"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <Text variant="titleMedium" className="truncate">
                  {promo.description ?? promo.code} applied
                </Text>
                <Text variant="caption" tone="secondary" className="truncate">
                  {promo.code} · {promo.savingsLabel ?? `Savings applied to cart`}
                </Text>
              </div>
              <button
                type="button"
                onClick={() => void removeOffer()}
                className="type-label-large text-error hover:underline"
              >
                Remove
              </button>
            </div>
          </section>
        )}

        {/* Signature BOGO Promotion Banner — only while the coupon is live */}
        {bogoOffer && (
          <BOGOBanner
            offer={bogoOffer}
            title={bogoOffer.title}
            description={bogoOffer.description}
            termsAndConditions={bogoOffer.termsAndConditions}
            onApplyCode={(code) => void submitCoupon(code)}
          />
        )}

        {/* Coupon entry */}
        <section aria-labelledby="coupon-heading" className="space-y-2">
          <Text id="coupon-heading" variant="titleMedium">
            Have a coupon?
          </Text>
          <CouponInput
            onSubmit={submitCoupon}
            busy={coupon.busy}
            error={coupon.error}
            success={coupon.success}
            onClearMessage={() => setCoupon({ busy: false, error: null, success: null })}
          />
        </section>

        {/* The coupon authority capped the list (W12-R6-F3): say so rather
            than presenting the first page as every offer that exists. */}
        {(status === "ready" || status === "refreshing") && truncated && (
          <OffersTruncatedNotice count={offers.length} />
        )}

        {/* Loading */}
        {(status === "loading" || status === "idle") && <OffersSkeleton />}

        {/* Error */}
        {status === "error" && (
          <OffersFailureState failure={failure} onRetry={() => void onRefresh()} />
        )}

        {/* Empty — zero offers is not a missing menu; say so in offer terms. */}
        {status === "empty" && <OffersFilteredEmpty />}

        {/* Sections — explicit empty state if the chosen filter no longer
            matches (e.g. after a refresh) or every offer expired. */}
        {(status === "ready" || status === "refreshing") && visibleSections.length === 0 && (
          <OffersFilteredEmpty
            onShowAll={
              effectiveFilter !== "all" && sections.length > 0
                ? () => setActiveFilter("all")
                : undefined
            }
          />
        )}
        {(status === "ready" || status === "refreshing") &&
          visibleSections.map((section) => (
            <section key={section.title} aria-label={section.title} className="space-y-2">
              <Text variant="titleMedium">{section.title}</Text>
              <div className="space-y-3">
                {section.items.map((offer) =>
                  offer.code ? (
                    <CouponCard
                      key={offer.id}
                      offer={offer}
                      applied={promo?.offerId === offer.id || promo?.code === offer.code}
                      onApply={applyOffer}
                      onRemove={() => void removeOffer()}
                    />
                  ) : (
                    <OfferListCard
                      key={offer.id}
                      offer={offer}
                      applied={promo?.offerId === offer.id}
                      busy={busyId === offer.id}
                      disabled={!hasItems && !offer.automatic}
                      onApply={applyOffer}
                      onRemove={() => void removeOffer()}
                      onViewTerms={openTerms}
                    />
                  ),
                )}
              </div>
            </section>
          ))}

        {/* No cart hint */}
        {!hasItems && status === "ready" && (
          <div className="flex items-start gap-3 rounded-[var(--radius-medium)] border border-divider bg-bg-secondary p-3">
            <ShoppingBag className="mt-0.5 h-4 w-4 text-text-secondary" aria-hidden />
            <Text variant="caption" tone="secondary">
              Add items to your cart to apply an offer at checkout.
            </Text>
          </div>
        )}

        {lastUpdated && (status === "ready" || status === "refreshing" || status === "empty") && (
          <Text variant="caption" tone="secondary" className="block text-center">
            Offers synced at {lastUpdated} · refreshes every few minutes
          </Text>
        )}
      </div>

      <OfferTermsSheet
        offer={termsOffer}
        open={termsOpen}
        onOpenChange={(o) => {
          setTermsOpen(o);
          if (!o) setTermsOffer(null);
        }}
      />
    </AppShell>
  );
}

export function OffersSkeleton() {
  return (
    <div className="space-y-3" aria-busy="true">
      <p role="status" aria-live="polite" aria-atomic="true" className="sr-only">
        Loading offers
      </p>
      {Array.from({ length: 4 }).map((_, i) => (
        <Skeleton key={i} className="h-32 w-full rounded-[var(--radius-large)]" />
      ))}
    </div>
  );
}
