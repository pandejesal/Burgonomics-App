import * as React from "react";
import { Clock, Flame, ChefHat, CheckCircle2, Bike, Store } from "lucide-react";
import { cn } from "@/lib/utils";
import type { Fulfillment } from "@/features/stores/models/Store";
import type { OrderStatusMeta } from "../models";
import { normalizeStatusCode } from "../utils/orderStatusEngine";

interface EstimatedDeliveryCountdownProps {
  fulfillment: Fulfillment;
  status: OrderStatusMeta;
  estimatedMinutes?: number;
  /**
   * Absolute ETA timestamp (order.estimatedAt). When present it wins over
   * the relative `estimatedMinutes` snapshot: remaining time is recomputed
   * from `Date.parse(estimatedAt) - now` every tick, so a stale relative
   * value (or a backgrounded tab) can never keep showing time remaining
   * after the estimate has actually passed — that state reads "Overdue".
   */
  estimatedAt?: string | null;
  className?: string;
}

const STAGES = [
  { key: "placed", label: "Order Placed", icon: CheckCircle2 },
  { key: "accepted", label: "Kitchen Accepted", icon: ChefHat },
  { key: "preparing", label: "On The Grill", icon: Flame },
  { key: "dispatched", label: "On The Way / Ready", icon: Bike },
];

/**
 * Terminal header copy by lifecycle kind. Only a completed order may read as a
 * success: a cancelled/failed order is terminal too, and the old single
 * "This order is complete" line (in success green) celebrated it.
 */
const TERMINAL_COPY: Record<string, string> = {
  completed: "This order is complete",
  cancelled: "This order was cancelled",
  failed: "This order did not complete",
};

export function EstimatedDeliveryCountdown({
  fulfillment,
  status,
  estimatedMinutes,
  estimatedAt,
  className,
}: EstimatedDeliveryCountdownProps) {
  const estimatedAtMs =
    typeof estimatedAt === "string" && estimatedAt ? Date.parse(estimatedAt) : NaN;
  const hasAbsoluteEstimate = Number.isFinite(estimatedAtMs);
  // P1-3: no fabricated default — an unknown estimate renders as
  // "Estimate unavailable" instead of a confident ticking countdown.
  const hasRelativeEstimate =
    typeof estimatedMinutes === "number" &&
    Number.isFinite(estimatedMinutes) &&
    estimatedMinutes >= 0;
  const hasEstimate = hasAbsoluteEstimate || hasRelativeEstimate;
  // A delivered / picked-up / completed order must never keep ticking a
  // countdown (or read "Overdue") when its receipt is reopened days later.
  const isTerminal = status.terminal === true || status.kind === "completed";

  const [nowMs, setNowMs] = React.useState(() => Date.now());
  React.useEffect(() => {
    setNowMs(Date.now());
  }, [estimatedAtMs]);

  // Relative fallback deadline, anchored once per estimatedMinutes value.
  // The old state counted down by exactly one second per interval callback,
  // which assumes the tab runs every interval: a backgrounded/frozen tab is
  // throttled and catches up with ONE callback, leaving the display minutes
  // behind the wall clock. Recording the deadline and recomputing from
  // Date.now() on every tick makes throttling unable to cause drift.
  // The first paint anchors to the nowMs captured for this render (not a
  // second Date.now() call that could be a millisecond later), so a fresh
  // mount always renders exactly `estimatedMinutes:00`; the effect below
  // re-anchors to the real clock after commit.
  const [relativeDeadlineMs, setRelativeDeadlineMs] = React.useState<number | null>(() =>
    hasRelativeEstimate ? nowMs + (estimatedMinutes as number) * 60_000 : null,
  );

  React.useEffect(() => {
    // Re-anchor from THIS moment when the estimate appears or changes; a
    // same-value re-render must not restart the countdown. nowMs is reset in
    // the same commit so a frozen-tab gap cannot be applied to the new
    // deadline.
    const now = Date.now();
    setNowMs(now);
    setRelativeDeadlineMs(hasRelativeEstimate ? now + (estimatedMinutes as number) * 60_000 : null);
  }, [estimatedMinutes, hasRelativeEstimate]);

  React.useEffect(() => {
    if (!hasEstimate || isTerminal) return;
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => clearInterval(timer);
  }, [hasEstimate, isTerminal]);

  // Absolute estimate: signed remaining seconds (negative = overdue).
  const absoluteRemainingSeconds = hasAbsoluteEstimate
    ? Math.round((estimatedAtMs - nowMs) / 1000)
    : null;
  const isOverdue = absoluteRemainingSeconds !== null && absoluteRemainingSeconds < 0;
  // Ceil so a partially elapsed second still reads as remaining; the deadline
  // is wall-clock based, so one throttled tick after a five-minute freeze
  // drops the display by ~five minutes instead of one second.
  const relativeRemainingSeconds =
    relativeDeadlineMs !== null ? Math.max(0, Math.ceil((relativeDeadlineMs - nowMs) / 1000)) : 0;
  const remainingSeconds =
    absoluteRemainingSeconds !== null
      ? Math.max(0, absoluteRemainingSeconds)
      : relativeRemainingSeconds;
  const overdueSeconds = isOverdue ? Math.abs(absoluteRemainingSeconds as number) : 0;

  const minutes = Math.floor(remainingSeconds / 60);
  const seconds = remainingSeconds % 60;
  const formattedCountdown = `${minutes}:${seconds.toString().padStart(2, "0")}`;
  const overdueMinutes = Math.floor(overdueSeconds / 60);
  const overdueRemainder = overdueSeconds % 60;
  const formattedOverdue = `${overdueMinutes}:${overdueRemainder.toString().padStart(2, "0")}`;

  // Determine active stage index. Exact codes are resolved FIRST: a
  // dispatched/ready order is also kind `in_progress`, and the old
  // kind-first branch pinned it to "On The Grill" while the 4th node stayed
  // future. The code is folded through the engine's ONE alias map first, so a
  // legacy spelling (ACCEPTED / ORDER_PLACED / KITCHEN_PREPARING) lands on the
  // same stage as its canonical code instead of falling back to node 0. The
  // coarse kind is only a fallback; an unknown status keeps the conservative
  // first stage.
  const statusKind = status.kind;
  const statusCode = normalizeStatusCode(status.code);
  let activeIndex = 0;
  if (statusCode === "PLACED") activeIndex = 1;
  else if (statusCode === "PREPARING") activeIndex = 2;
  else if (
    statusCode === "OUT_FOR_DELIVERY" ||
    statusCode === "READY_FOR_PICKUP" ||
    statusCode === "READY_TO_SERVE"
  )
    activeIndex = 3;
  else if (statusKind === "completed") activeIndex = 3;
  else if (statusKind === "in_progress") activeIndex = 2;

  const isDelivery = fulfillment === "delivery";

  return (
    <div
      className={cn(
        "space-y-5 rounded-2xl border border-divider bg-surface p-5 shadow-xs",
        className,
      )}
    >
      {/* Header with Countdown */}
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-primary/10 text-primary-text">
            <Clock className="h-4 w-4" aria-hidden />
          </div>
          <div className="min-w-0">
            <h3 className="type-title-large text-text">
              {isDelivery
                ? "Estimated Delivery"
                : fulfillment === "dinein"
                  ? "Estimated Serving Time"
                  : "Estimated Pickup"}
            </h3>
            <p className="text-sm leading-relaxed text-text-secondary">
              {isDelivery
                ? "Arriving at your doorstep"
                : fulfillment === "dinein"
                  ? "Being served at your table"
                  : "Counter collection in store"}
            </p>
          </div>
        </div>

        <div className="shrink-0 text-right">
          {isTerminal ? (
            <>
              <span
                className={cn(
                  "text-sm font-semibold",
                  statusKind === "completed" ? "text-success" : "text-text-secondary",
                )}
              >
                {status.label || (isDelivery ? "Delivered" : "Completed")}
              </span>
              <span className="block text-sm font-medium text-text-secondary">
                {TERMINAL_COPY[statusKind] ?? "This order is closed"}
              </span>
            </>
          ) : hasEstimate ? (
            isOverdue ? (
              <>
                <span className="text-2xl font-semibold tabular-nums text-error">Overdue</span>
                <span className="block text-sm font-medium text-text-secondary tabular-nums">
                  {formattedOverdue} past estimate
                </span>
              </>
            ) : (
              <>
                <span className="text-2xl font-semibold tabular-nums text-accent">
                  {formattedCountdown}
                </span>
                <span className="block text-sm font-medium text-text-secondary">
                  Time remaining
                </span>
              </>
            )
          ) : (
            <span className="text-sm font-semibold text-text-secondary">Estimate unavailable</span>
          )}
        </div>
      </div>

      {/* Makeline 4-stage visual progress bar */}
      <div className="pt-2">
        <div className="relative flex items-center justify-between">
          <div className="absolute left-0 top-1/2 -z-0 h-1 w-full -translate-y-1/2 rounded-full bg-bg-secondary">
            <div
              className="h-full rounded-full bg-primary transition-all duration-500"
              style={{
                width: `${Math.min(100, (activeIndex / 3) * 100)}%`,
              }}
            />
          </div>

          {STAGES.map((stage, idx) => {
            const isCompleted = activeIndex >= idx;
            const isCurrent = activeIndex === idx;
            const Icon = stage.key === "dispatched" && !isDelivery ? Store : stage.icon;

            return (
              <div key={stage.key} className="relative z-10 flex flex-col items-center gap-1.5">
                <div
                  className={cn(
                    "flex h-8 w-8 items-center justify-center rounded-full border-2 bg-surface transition-all",
                    isCompleted
                      ? "border-primary bg-primary text-primary-foreground shadow-xs"
                      : "border-divider text-text-secondary",
                    isCurrent && "ring-4 ring-primary/20 animate-pulse",
                  )}
                >
                  <Icon className="h-4 w-4" aria-hidden />
                </div>
                {/* Four stage labels share one phone row: 12px is the floor
                    here, still well above the previous 9px. */}
                <span
                  className={cn(
                    "max-w-[65px] text-center text-xs leading-tight",
                    isCompleted ? "font-medium text-text" : "font-medium text-text-secondary",
                  )}
                >
                  {stage.key === "dispatched"
                    ? isDelivery
                      ? "On The Way"
                      : fulfillment === "dinein"
                        ? "Ready to Serve"
                        : "Ready at Counter"
                    : stage.label}
                </span>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

export default EstimatedDeliveryCountdown;
