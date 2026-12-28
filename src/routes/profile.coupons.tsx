import * as React from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { Check, Copy } from "lucide-react";

import { ProtectedRoute } from "@/features/auth/components/ProtectedRoute";
import { AppShell } from "@/shared/layouts/AppShell";
import { cn } from "@/lib/utils";
import { useOffersStore } from "@/features/offers/state/offersStore";
import type { Offer } from "@/features/offers/models";
import { useStoreSelection } from "@/features/stores/state/storeStore";
import { useCartStore } from "@/features/cart/state/cartStore";

export const Route = createFileRoute("/profile/coupons")({
  head: () => ({
    meta: [
      { title: "My coupons — Burgonomics" },
      { name: "description", content: "Your available Burgonomics coupon codes." },
    ],
  }),
  component: Page,
});

export type CouponClass = "available" | "used" | "expired" | "unavailable";

/**
 * Server status wins, but an `expiresAt` in the past is expired even when a
 * stale cached offer still says "active". Zero-value and code-less offers
 * can never be copied/applied, so they are not presented as usable.
 */
export function classifyCoupon(
  offer: Offer,
  nowMs: number = Date.now(),
): { cls: CouponClass; reason: string } {
  if (!offer.code?.trim()) return { cls: "unavailable", reason: "No coupon code" };
  const { value, maxDiscount } = offer.discount ?? ({} as Offer["discount"]);
  if (value === 0 || (value === undefined && maxDiscount === 0)) {
    return { cls: "unavailable", reason: "No discount value" };
  }
  if (offer.status === "exhausted") return { cls: "used", reason: "Already used" };
  const expiry = offer.expiresAt ? Date.parse(offer.expiresAt) : Number.NaN;
  if (offer.status === "expired" || (!Number.isNaN(expiry) && expiry <= nowMs)) {
    return { cls: "expired", reason: "Expired" };
  }
  if (offer.status === "upcoming") return { cls: "unavailable", reason: "Not available yet" };
  if (offer.status === "ineligible") return { cls: "unavailable", reason: "Not available for you" };
  return { cls: "available", reason: "" };
}

function Page() {
  return (
    <ProtectedRoute>
      <Body />
    </ProtectedRoute>
  );
}

function Body() {
  const storeId = useStoreSelection((s) => s.activeStore?.id);
  const fulfillment = useStoreSelection((s) => s.fulfillment);
  const status = useOffersStore((s) => s.status);
  const offers = useOffersStore((s) => s.offers);
  const failure = useOffersStore((s) => s.failure);
  const load = useOffersStore((s) => s.load);
  // Promo code only; never trust it for eligibility (server decides at apply).
  const appliedCode = useCartStore((s) => s.promo?.code ?? null);

  const [copiedCode, setCopiedCode] = React.useState<string | null>(null);
  const [announcement, setAnnouncement] = React.useState("");
  const timer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  React.useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  React.useEffect(() => {
    void load({ storeId, fulfillment: fulfillment ?? undefined });
  }, [storeId, fulfillment, load]);

  const copyCode = async (code: string) => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("clipboard unavailable");
      await navigator.clipboard.writeText(code);
      setCopiedCode(code);
      setAnnouncement(`Coupon code ${code} copied.`);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopiedCode(null), 2000);
    } catch {
      setCopiedCode(null);
      setAnnouncement(`Copy didn't work — the code is ${code}.`);
    }
  };

  const now = Date.now();
  const classified = offers
    .filter((o) => o.code?.trim())
    .map((offer) => ({ offer, ...classifyCoupon(offer, now) }));
  const available = classified.filter((c) => c.cls === "available");
  const unavailable = classified.filter((c) => c.cls !== "available");
  const loading = status === "loading" || status === "idle";

  const renderCard = ({ offer, cls, reason }: (typeof classified)[number]) => {
    const code = offer.code!.trim();
    const usable = cls === "available";
    const applied = usable && appliedCode === code;
    const label = applied ? "Applied" : reason || "Available";
    return (
      <li
        key={offer.id}
        className={cn(
          "rounded-2xl border bg-surface p-4 shadow-xs",
          applied ? "border-success bg-success/10" : "border-divider",
          !usable && "opacity-80",
        )}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <p className="text-sm font-semibold text-accent-foreground">
              {offer.discount?.label || offer.title}
            </p>
            <h3 className="type-title-large text-text">{offer.title}</h3>
            <p className="text-sm text-text-secondary">{offer.description}</p>
            <p className="text-sm font-semibold" role="status">
              {label}
            </p>
            {offer.expiresAt && usable && (
              <p className="text-sm text-text-secondary">
                Expires {new Date(offer.expiresAt).toLocaleDateString()}
              </p>
            )}
          </div>
          <button
            type="button"
            disabled={!usable}
            aria-disabled={!usable}
            aria-label={
              usable ? `Copy coupon code ${code}` : `Coupon ${code} unavailable: ${reason}`
            }
            onClick={() => void copyCode(code)}
            className="inline-flex min-h-11 shrink-0 items-center gap-1 rounded-md border border-dashed border-primary bg-bg-secondary px-2.5 py-1 text-sm font-semibold text-primary-text disabled:cursor-not-allowed disabled:opacity-60"
          >
            <span>{code}</span>
            {copiedCode === code ? (
              <Check className="h-4 w-4 text-success" aria-hidden />
            ) : (
              <Copy className="h-4 w-4 text-text-secondary" aria-hidden />
            )}
          </button>
        </div>
      </li>
    );
  };

  return (
    <AppShell title="My coupons" backTo="/profile" showTabs showTopBar>
      <div className="mx-auto max-w-[520px] space-y-5 px-4 py-4">
        <p aria-live="polite" aria-atomic="true" className="sr-only">
          {announcement}
        </p>
        {loading ? (
          <p role="status" className="py-10 text-center text-sm text-text-secondary">
            Loading your coupons…
          </p>
        ) : status === "error" ? (
          failure?.requiresAuth ? (
            <section role="alert" className="space-y-3 py-10 text-center">
              <h2 className="type-title-large">Sign in to see your coupons</h2>
              <p className="text-sm text-text-secondary">{failure.message}</p>
              <a
                href="/auth/login?redirect=%2Fprofile%2Fcoupons"
                className="inline-flex min-h-11 items-center rounded-xl bg-primary px-4 py-2 font-semibold text-primary-foreground"
              >
                Sign in
              </a>
            </section>
          ) : (
            <section role="alert" className="space-y-3 py-10 text-center">
              <h2 className="type-title-large">We couldn't load your coupons</h2>
              {failure?.message && <p className="text-sm text-text-secondary">{failure.message}</p>}
              {(!failure || failure.retryable) && (
                <button
                  type="button"
                  onClick={() =>
                    void load({ storeId, fulfillment: fulfillment ?? undefined }, { force: true })
                  }
                  className="min-h-11 rounded-xl bg-primary px-4 py-2 font-semibold text-primary-foreground"
                >
                  Try again
                </button>
              )}
            </section>
          )
        ) : classified.length === 0 ? (
          <section className="space-y-3 py-10 text-center">
            <h2 className="type-title-large">No coupons yet</h2>
            <p className="text-sm text-text-secondary">
              When an offer gives you a code, it will appear here.
            </p>
            <Link
              to="/offers"
              className="inline-flex min-h-11 items-center rounded-xl bg-primary px-4 py-2 font-semibold text-primary-foreground"
            >
              Browse offers
            </Link>
          </section>
        ) : (
          <>
            {available.length > 0 && (
              <section aria-label="Available coupons" className="space-y-3">
                <h2 className="type-title-large">Available</h2>
                <ul className="space-y-3">{available.map(renderCard)}</ul>
              </section>
            )}
            {available.length === 0 && (
              <p role="status" className="text-sm text-text-secondary">
                No coupons available right now.
              </p>
            )}
            {unavailable.length > 0 && (
              <section aria-label="Unavailable coupons" className="space-y-3">
                <h2 className="type-title-large">Unavailable</h2>
                <ul className="space-y-3">{unavailable.map(renderCard)}</ul>
              </section>
            )}
          </>
        )}
      </div>
    </AppShell>
  );
}
