import * as React from "react";
import { Tag, X, Sparkles, Loader2 } from "lucide-react";
import { Link } from "@tanstack/react-router";
import { AppButton } from "@/shared/components/common/AppButton";
import { Text } from "@/shared/components/common/Text";
import { formatINR } from "@/core/utils/format";
import { toUserMessage } from "@/core/errors/userMessages";
import { cartRepository } from "@/features/cart/repositories/CartRepository";
import type { AppliedPromo } from "@/features/cart/models";

interface Props {
  applied: AppliedPromo | null;
  onChanged: () => void;
  /** Show a "Browse offers" link. Defaults to true. */
  showBrowseLink?: boolean;
}

/**
 * P1-14 (mirrors `routes/offers.tsx`): `offersService` returns copy written
 * for customers — including the dynamic parts (the quoted code, the ₹
 * shortfall to unlock a minimum) that generic text would lose — while
 * `CartRepository.applyPromo`'s catch wraps raw exception text in
 * `PRICING_CALCULATION_ERROR`. Only the curated codes below pass through
 * verbatim; every other code is logged and mapped.
 */
const CURATED_PROMO_CODES = new Set([
  "INVALID_CODE",
  "COUPON_NOT_FOUND",
  "COUPON_INVALID",
  "COUPON_INACTIVE",
  "COUPON_EXPIRED",
  "COUPON_NOT_STARTED",
  "MIN_ORDER_NOT_MET",
  "COUPON_BRANCH_MISMATCH",
  "COUPON_CUSTOMER_MISMATCH",
  "COUPON_PER_CUSTOMER_LIMIT",
  "COUPON_SIGN_IN_REQUIRED",
  "COUPON_EXHAUSTED",
  "COUPON_NO_DISCOUNT",
  "COUPON_USAGE_UNAVAILABLE",
  "COUPON_REJECTED",
  "OFFER_INELIGIBLE",
  "OFFER_NOT_FOUND",
  "OFFER_ERROR",
  "CART_EMPTY",
]);

function promoFailureMessage(error: { code: string; message: string }): string {
  if (CURATED_PROMO_CODES.has(error.code)) return error.message;
  console.error("[promo] apply failed:", error);
  return toUserMessage(error);
}

/**
 * Codes that mean the coupon itself is dead for this customer — expired, used
 * up, targeted elsewhere, withdrawn. Only these may delete a rehydrated promo.
 *
 * Everything else (AUTH_REQUIRED, `*_NOT_CONFIGURED`, a 5xx / retryable
 * `PRICING_CALCULATION_ERROR`) is a failure to CHECK, not proof the coupon is
 * invalid: the old code deleted a still-valid promo on those and blamed the
 * coupon. See W6-R1-F1.
 */
const COUPON_DEATH_CODES = new Set([
  "INVALID_CODE",
  "COUPON_NOT_FOUND",
  "COUPON_INVALID",
  "COUPON_INACTIVE",
  "COUPON_EXPIRED",
  "COUPON_NOT_STARTED",
  "COUPON_BRANCH_MISMATCH",
  "COUPON_CUSTOMER_MISMATCH",
  "COUPON_PER_CUSTOMER_LIMIT",
  "COUPON_EXHAUSTED",
  "COUPON_NO_DISCOUNT",
  "COUPON_REJECTED",
  "COUPON_SLOT_EXPIRED",
  "COUPON_SLOT_WRONG_INTENT",
  "COUPON_ORDER_CONFLICT",
  "COUPON_PRICE_CHANGED",
  "COUPON_NOT_SUPPORTED_FOR_WALKIN",
  "OFFER_INELIGIBLE",
  "OFFER_NOT_FOUND",
]);

/** Refusals answered by signing in again — the coupon is not the problem. */
const PROMO_AUTH_CODES = new Set([
  "AUTH_REQUIRED",
  "UNAUTHORIZED",
  "SESSION_EXPIRED",
  "AUTH_REFRESH_FAILED",
  "COUPON_SIGN_IN_REQUIRED",
]);

/**
 * What to do with an already-applied promo when revalidation failed:
 * `remove` only for a definitive coupon death, `keep` for every check failure.
 */
export function promoRevalidationOutcome(
  appliedCode: string,
  error: { code: string; retryable?: boolean; statusCode?: number },
): { action: "keep" | "remove"; message: string } {
  // A transient/retryable check failure NEVER proves the coupon died — check it
  // before COUPON_DEATH_CODES so even a retryable response carrying a listed
  // code cannot delete a still-valid promo. Throttling (429) is likewise a
  // check failure, not a coupon refusal.
  if (error.retryable === true || error.statusCode === 429) {
    return {
      action: "keep",
      message: `Couldn't re-check coupon ${appliedCode}. Check your connection — it will be checked again at checkout.`,
    };
  }
  if (PROMO_AUTH_CODES.has(error.code)) {
    return {
      action: "keep",
      message: `Sign in again to re-check coupon ${appliedCode}. It will be checked again at checkout.`,
    };
  }
  if (error.code.endsWith("_NOT_CONFIGURED")) {
    return {
      action: "keep",
      message: `Coupon checks aren't available on this build. Coupon ${appliedCode} is saved and will be checked at checkout.`,
    };
  }
  if (COUPON_DEATH_CODES.has(error.code)) {
    return {
      action: "remove",
      message: `Coupon ${appliedCode} is no longer valid and was removed.`,
    };
  }
  return {
    action: "keep",
    message: `Couldn't re-check coupon ${appliedCode} just now. It will be checked again at checkout.`,
  };
}

/**
 * PromoInput — coupon entry field. All validation and discount
 * calculation happens inside `cartRepository.applyPromo`, which
 * delegates to `OfferRepository`. No local coupon logic.
 */
export function PromoInput({ applied, onChanged, showBrowseLink = true }: Props) {
  const [code, setCode] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [removing, setRemoving] = React.useState(false);
  const removingRef = React.useRef(false);
  const revalidatedRef = React.useRef(false);

  // Revalidate a rehydrated promo once on mount: the persisted discount is
  // never trusted (see cartStore migrate). Success refreshes the amount,
  // failure drops the coupon with an explicit message.
  React.useEffect(() => {
    if (!applied || revalidatedRef.current) return;
    revalidatedRef.current = true;
    let cancelled = false;
    void (async () => {
      const res = await cartRepository.applyPromo({ code: applied.code, offerId: applied.offerId });
      if (cancelled || removingRef.current) return;
      if (!res.success) {
        // A network/5xx refusal is not proof the coupon died — and neither is a
        // FENCED/SUPERSEDED quote ("PRICING_CALCULATION_ERROR", retryable) from
        // a newer cart edit. AUTH_REQUIRED / NOT_CONFIGURED are failures to
        // CHECK too. Deleting the current promo on any of those forced the
        // customer to retype a valid code and blamed the coupon (W6-R1-F1).
        const outcome = promoRevalidationOutcome(applied.code, res.error);
        setError(outcome.message);
        if (outcome.action === "keep") return;
        await cartRepository.removePromo();
        onChanged();
      } else if (res.data.discount !== applied.discount) {
        onChanged();
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const promoErrorId = "promo-code-error";

  const apply = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!code.trim() || busy) return;
    setBusy(true);
    setError(null);
    const res = await cartRepository.applyPromo(code);
    setBusy(false);
    if (!res.success) {
      setError(promoFailureMessage(res.error));
      return;
    }
    setCode("");
    onChanged();
  };

  const remove = async () => {
    // Ref guard blocks a second activation in the same tick, before the
    // disabled state has re-rendered; `removing` drives the visible feedback.
    if (removingRef.current) return;
    removingRef.current = true;
    setRemoving(true);
    try {
      const res = await cartRepository.removePromo();
      if (res && !res.success) {
        setError(promoFailureMessage(res.error));
        return;
      }
      setError(null);
      onChanged();
    } catch {
      setError("Couldn't remove coupon. Please try again.");
    } finally {
      removingRef.current = false;
      setRemoving(false);
    }
  };

  if (applied) {
    return (
      <div className="space-y-2">
        <div className="flex items-center justify-between rounded-[var(--radius-medium)] border border-success/40 bg-success/5 p-3">
          <div className="flex min-w-0 items-center gap-2">
            <Tag className="h-4 w-4 shrink-0 text-success" aria-hidden />
            <div className="min-w-0">
              <Text variant="titleMedium" className="break-words">
                {applied.description ?? applied.code}
              </Text>
              <Text variant="caption" tone="secondary" className="break-words">
                {applied.code} · {applied.savingsLabel ?? `−${formatINR(applied.discount)}`}
              </Text>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void remove()}
            disabled={removing}
            aria-busy={removing || undefined}
            aria-label="Remove offer"
            className="grid h-11 w-11 shrink-0 place-items-center rounded-full text-text-secondary hover:bg-bg-secondary disabled:cursor-not-allowed disabled:opacity-60"
          >
            {removing ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
            ) : (
              <X className="h-4 w-4" aria-hidden />
            )}
          </button>
        </div>
        {error && (
          <div className="rounded-[var(--radius-medium)] border border-warning/40 bg-warning/10 px-3 py-2">
            <Text
              id={promoErrorId}
              variant="caption"
              tone="secondary"
              className="break-words text-warning-text"
              role="alert"
            >
              {error}
            </Text>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <form onSubmit={apply} className="space-y-1">
        <div className="flex flex-wrap items-center gap-2 rounded-[var(--radius-medium)] border border-text-secondary/60 bg-surface px-3">
          <label className="flex min-w-0 flex-[1_1_8rem] items-center gap-2">
            <Tag className="h-4 w-4 shrink-0 text-text-secondary" aria-hidden />
            <input
              type="text"
              value={code}
              onChange={(e) => {
                setCode(e.target.value.toUpperCase());
                if (error) setError(null);
              }}
              placeholder="Enter coupon code"
              aria-label="Coupon code"
              aria-invalid={error ? true : false}
              aria-describedby={error ? promoErrorId : undefined}
              autoCapitalize="characters"
              autoCorrect="off"
              spellCheck={false}
              className="min-h-[44px] min-w-0 flex-1 bg-transparent outline-none type-body-large placeholder:text-text-placeholder"
            />
          </label>
          <AppButton type="submit" variant="ghost" size="sm" disabled={!code.trim()} loading={busy}>
            Apply
          </AppButton>
        </div>
        {error && (
          <Text id={promoErrorId} variant="caption" tone="error" role="alert">
            {error}
          </Text>
        )}
      </form>
      {showBrowseLink && (
        <Link
          to="/offers"
          className="inline-flex min-h-11 items-center gap-1.5 type-label-large text-primary-text hover:underline"
        >
          <Sparkles className="h-4 w-4" aria-hidden />
          Browse available offers
        </Link>
      )}
    </div>
  );
}
