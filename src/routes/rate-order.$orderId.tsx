import * as React from "react";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { Star, CheckCircle2 } from "lucide-react";

import { ProtectedRoute } from "@/features/auth/components/ProtectedRoute";
import { AppShell } from "@/shared/layouts/AppShell";
import { useHydrated } from "@/shared/hooks/useHydrated";
import { toUserMessage } from "@/core/errors/userMessages";
import { orderRepository } from "@/features/orders/repositories/OrderRepository";
import type { Order } from "@/features/orders/models";

export const Route = createFileRoute("/rate-order/$orderId")({
  head: () => ({
    meta: [
      { title: "Rate your order — Burgonomics" },
      { name: "description", content: "Tell the store how your order was." },
    ],
  }),
  component: RateOrderPage,
});

const RATING_TAGS = ["Hot & Fresh", "Crispy Buns", "Fast Delivery", "Great Packaging"] as const;
const STARS = [1, 2, 3, 4, 5] as const;

interface SavedRating {
  stars: number;
  tags: string[];
  sent: boolean;
}

function readSavedRating(orderId: string): SavedRating | null {
  try {
    const raw = localStorage.getItem(`burgonomics.ratings.${orderId}`);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const { stars, tags, sent } = parsed as { stars?: unknown; tags?: unknown; sent?: unknown };
    if (typeof stars !== "number" || !Number.isInteger(stars) || stars < 1 || stars > 5) return null;
    return {
      stars,
      tags: Array.isArray(tags) ? tags.filter((t): t is string => typeof t === "string") : [],
      sent: sent === true,
    };
  } catch {
    return null;
  }
}

function persistRating(orderId: string, rating: SavedRating): void {
  try {
    localStorage.setItem(`burgonomics.ratings.${orderId}`, JSON.stringify(rating));
  } catch {
    // Private mode: the server result still drives this view; only the
    // on-device draft/already-rated cache is lost.
  }
}

export function RateOrderPage() {
  const { orderId } = Route.useParams();
  const navigate = useNavigate();
  const hydrated = useHydrated();

  const savedRef = React.useRef<SavedRating | null | undefined>(undefined);
  if (savedRef.current === undefined) savedRef.current = readSavedRating(orderId);
  const saved = savedRef.current;

  const [order, setOrder] = React.useState<Order | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [rating, setRating] = React.useState<number | null>(saved?.stars ?? null);
  const [selectedTags, setSelectedTags] = React.useState<string[]>(saved?.tags ?? []);
  const [submitted, setSubmitted] = React.useState(saved?.sent === true);
  const [alreadyRated, setAlreadyRated] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = React.useState(false);
  // Synchronous duplicate-submit guard: React state lands after the tick,
  // so two clicks in the same frame would both pass an isSubmitting check.
  const submittingRef = React.useRef(false);
  const starRefs = React.useRef<Array<HTMLButtonElement | null>>([]);

  const loadOrder = React.useCallback(async () => {
    if (!hydrated) return;
    setLoading(true);
    setLoadError(null);
    try {
      const res = await orderRepository.getOrder(orderId);
      if (res.success) {
        setOrder(res.data ?? null);
      } else {
        console.error("[rate-order] load failed:", res.error);
        setLoadError(toUserMessage(res));
      }
    } catch (err) {
      console.error("[rate-order] load exception:", err);
      setLoadError("Could not load this order.");
    } finally {
      setLoading(false);
    }
  }, [hydrated, orderId]);

  React.useEffect(() => {
    void loadOrder();
  }, [loadOrder]);

  const statusCode = typeof order?.status?.code === "string" ? order.status.code : "";
  const isCancelled =
    order?.status?.kind === "cancelled" ||
    order?.status?.kind === "failed" ||
    statusCode.toUpperCase().includes("CANCEL");
  // Only a delivered/completed order can be rated — never an in-flight,
  // unpaid or cancelled one, whatever the URL says.
  const rateable = Boolean(order) && order?.status?.kind === "completed" && !isCancelled;

  const handleStarKeyDown = (event: React.KeyboardEvent) => {
    const current = rating ?? 1;
    let next: number | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowUp") next = Math.min(5, current + 1);
    else if (event.key === "ArrowLeft" || event.key === "ArrowDown") next = Math.max(1, current - 1);
    else if (event.key === "Home") next = 1;
    else if (event.key === "End") next = 5;
    if (next === null) return;
    event.preventDefault();
    setRating(next);
    starRefs.current[next - 1]?.focus();
  };

  const handleSubmit = () => {
    if (!rating || !rateable || submitted || submittingRef.current) return;
    const stars = rating;
    const tags = [...selectedTags];

    // Offline: never claim success and never fire a doomed request. Keep
    // the draft (sent:false) so the choice survives a reload/offline gap.
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      persistRating(orderId, { stars, tags, sent: false });
      setError("You appear to be offline. Your rating is saved on this device — reconnect and submit again.");
      return;
    }

    submittingRef.current = true;
    setIsSubmitting(true);
    setError(null);
    void orderRepository
      .submitRating({ orderId, stars, tags })
      .then((result) => {
        if (result.success) {
          persistRating(orderId, { stars, tags, sent: true });
          setSubmitted(true);
          return;
        }
        // Already rated (409): treat as terminal, not retryable — resubmitting
        // can only fail again. Remember it so the form never reopens.
        if (result.error.code === "ALREADY_RATED" || /already rated/i.test(result.error.message)) {
          persistRating(orderId, { stars, tags, sent: true });
          setAlreadyRated(true);
          setSubmitted(true);
          return;
        }
        persistRating(orderId, { stars, tags, sent: false });
        setError(result.error.message);
      })
      .catch(() => {
        persistRating(orderId, { stars, tags, sent: false });
        setError("We couldn't send your rating. Please check your connection and try again.");
      })
      .finally(() => {
        submittingRef.current = false;
        setIsSubmitting(false);
      });
  };

  const shell = (children: React.ReactNode) => (
    <ProtectedRoute>
      <AppShell title="Rate your order" backTo="/orders" showTabs={false} showTopBar>
        <div className="mx-auto max-w-[560px] space-y-4 px-4 py-4">{children}</div>
      </AppShell>
    </ProtectedRoute>
  );

  if (!hydrated || loading) {
    return shell(<p role="status">Loading your order…</p>);
  }
  if (loadError) {
    return shell(
      <div role="alert" className="space-y-3">
        <p>Couldn&rsquo;t load this order.</p>
        <p>{loadError}</p>
        <button type="button" onClick={() => void loadOrder()} className="min-h-11">
          Try again
        </button>
      </div>,
    );
  }
  if (!order) {
    return shell(<p role="status">Order not found. We couldn&rsquo;t locate this order.</p>);
  }
  if (submitted) {
    return shell(
      <div role="status" className="flex items-start gap-2">
        <CheckCircle2 className="h-4 w-4" aria-hidden />
        <span>
          {alreadyRated
            ? "This order was already rated. Thanks for your feedback."
            : "Thanks — your rating was sent to the store."}
        </span>
      </div>,
    );
  }
  if (!rateable) {
    return shell(
      <div role="status" className="space-y-3">
        <p>
          {isCancelled
            ? "This order was cancelled, so it can't be rated."
            : "You can rate this order after it's delivered."}
        </p>
        <button type="button" onClick={() => void navigate({ to: "/orders" })} className="min-h-11">
          View your orders
        </button>
      </div>,
    );
  }

  const activeStar = rating ?? 1;
  return shell(
    <section aria-labelledby="rate-order-heading" className="space-y-4">
      <h1 id="rate-order-heading" className="type-title-large">
        How was your meal?
      </h1>
      <div
        role="radiogroup"
        aria-label="Your star rating"
        aria-describedby={error ? "rate-order-error" : undefined}
        onKeyDown={handleStarKeyDown}
        className="flex flex-wrap items-center gap-1"
      >
        {STARS.map((star) => (
          <button
            key={star}
            ref={(el) => {
              starRefs.current[star - 1] = el;
            }}
            type="button"
            role="radio"
            aria-checked={rating === star}
            aria-label={`${star} star${star === 1 ? "" : "s"}`}
            tabIndex={star === activeStar ? 0 : -1}
            onClick={() => setRating(star)}
            className="flex h-11 w-11 cursor-pointer items-center justify-center rounded-full text-text-secondary transition-colors hover:text-accent-text"
          >
            <Star
              aria-hidden
              className={`h-6 w-6 ${rating !== null && rating >= star ? "text-accent-text fill-current" : ""}`}
            />
          </button>
        ))}
      </div>
      <div className="flex flex-wrap gap-1.5" aria-label="Rating tags (optional)">
        {RATING_TAGS.map((tag) => (
          <button
            key={tag}
            type="button"
            aria-pressed={selectedTags.includes(tag)}
            onClick={() =>
              setSelectedTags((prev) =>
                prev.includes(tag) ? prev.filter((t) => t !== tag) : [...prev, tag],
              )
            }
            className="min-h-11 cursor-pointer rounded-full border px-3 type-caption font-medium"
          >
            {tag}
          </button>
        ))}
      </div>
      <button
        type="button"
        onClick={handleSubmit}
        disabled={!rating || isSubmitting}
        aria-busy={isSubmitting}
        className="min-h-11 w-full cursor-pointer rounded-full bg-primary px-4 py-2 type-button-sm text-primary-foreground disabled:cursor-not-allowed disabled:opacity-50"
      >
        {isSubmitting ? "Sending…" : "Submit rating"}
      </button>
      {error && (
        <p id="rate-order-error" role="alert" className="type-caption text-error">
          {error}
        </p>
      )}
    </section>,
  );
}
