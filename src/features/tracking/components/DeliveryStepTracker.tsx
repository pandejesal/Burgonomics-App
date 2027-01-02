import React from "react";
import { Check, Flame, Bike, PartyPopper, Clock, Utensils, AlertCircle } from "lucide-react";
import { isDev } from "@/core/config";
import type { PorterTrackingState } from "../hooks/usePorterLiveTracking";

interface DeliveryStepTrackerProps {
  tracking: PorterTrackingState;
  onAdvanceDevStatus?: () => void;
}

/**
 * Announces stage changes without double-speaking the page title: silent on
 * first mount (the title/heading already names the screen), then "Stage
 * name. Stage description." on every subsequent change.
 */
function useStageAnnouncement(stageName: string, stageDescription: string): string {
  const isFirstMount = React.useRef(true);
  const [announcement, setAnnouncement] = React.useState("");
  React.useEffect(() => {
    if (isFirstMount.current) {
      isFirstMount.current = false;
      return;
    }
    setAnnouncement(`${stageName}. ${stageDescription}`);
  }, [stageName, stageDescription]);
  return announcement;
}

export function DeliveryStepTracker({ tracking, onAdvanceDevStatus }: DeliveryStepTrackerProps) {
  const {
    currentStage,
    stageName,
    stageDescription,
    etaMinutes,
    isDineIn,
    tableNumber,
    isTakeawayOrDineIn,
    isCancelled,
    isDelivered,
    riderName,
    riderPhone,
    riderVehicleNumber,
    paymentState,
    awaitingCourier,
  } = tracking;

  // CUS-16 follow-up: an online order exists before Razorpay opens, so an
  // abandoned payment leaves a PLACED order nobody has paid for. Step 1 used
  // to read "Placed / Confirmed" and render as the current stage, which told
  // the customer (and anyone reading the screen) the order was confirmed when
  // the kitchen had never received it. While the payment is unconfirmed the
  // stepper names the payment itself and marks NO stage done or current.
  const paymentUnresolved = paymentState === "unpaid" || paymentState === "confirming";
  const isConfirmedAtKitchen = stageName === "Order confirmed" || currentStage >= 2;
  const stepOneTitle = paymentUnresolved ? "Payment" : "Placed";
  const stepOneSub = paymentUnresolved
    ? paymentState === "confirming"
      ? "Confirming"
      : "Pending"
    : isConfirmedAtKitchen
      ? "Confirmed"
      : "Awaiting kitchen";
  // 0 means "no stage is current": the progress fill stays empty and every
  // step renders as future until the server records the payment.
  const displayStage = paymentUnresolved ? 0 : currentStage;

  // (Computed before the cancelled early return so the single announcement
  // hook below speaks exactly what the screen shows.)
  const hasCourierDetails = Boolean(riderName || riderPhone || riderVehicleNumber);
  const courierUnconfirmed = currentStage === 3 && !isTakeawayOrDineIn && !hasCourierDetails;
  // The status itself says "ready for pickup", not "out for delivery" — this
  // stays true even if the order already carries an assigned rider's details.
  const readyAwaitingCourier = awaitingCourier === true;
  // Rider-cancel rebooking shares stage 3 but is not "ready at outlet": keep
  // its honest "arranging another rider" description instead of overwriting it.
  const earlyDescription =
    tracking.isRiderRebooking === true
      ? stageDescription
      : readyAwaitingCourier
        ? "Ready at outlet; courier not dispatched."
        : courierUnconfirmed
          ? "Out for delivery — courier details appear after dispatch"
          : stageDescription;
  const stageAnnouncement = useStageAnnouncement(
    stageName,
    isCancelled ? stageDescription : earlyDescription,
  );

  if (isCancelled) {
    return (
      <div className="space-y-3 rounded-3xl border border-error/30 bg-error/10 p-5">
        <div className="flex items-center gap-2.5 text-sm font-semibold text-error">
          <AlertCircle className="h-5 w-5 shrink-0" aria-hidden />
          {/* Title from the state itself so CANCELLED and FAILED (and any
              future terminal state) render their own honest name instead of a
              hard-coded "Order Cancelled". */}
          <span>{stageName}</span>
        </div>
        <p className="text-sm leading-relaxed text-text-secondary">{stageDescription}</p>
        <p role="status" aria-live="polite" aria-atomic="true" className="sr-only">
          {stageAnnouncement}
        </p>
      </div>
    );
  }

  // `description` stays the name the banner and steps read; it aliases the
  // pre-return computation so the announcement hook speaks the same copy.
  const description = earlyDescription;

  const steps = [
    {
      stage: 1,
      title: stepOneTitle,
      sub: stepOneSub,
      icon: Check,
    },
    {
      stage: 2,
      title: "Grilling",
      sub: "In Kitchen",
      icon: Flame,
    },
    {
      stage: 3,
      // W11-R1-F5: dine-in is table service, not counter pickup.
      title: isDineIn
        ? "Serving"
        : isTakeawayOrDineIn || readyAwaitingCourier
          ? "Ready"
          : "On the Way",
      sub: isDineIn
        ? tableNumber
          ? `Table ${tableNumber}`
          : "Table service"
        : isTakeawayOrDineIn
          ? "At Counter"
          : readyAwaitingCourier
            ? "Awaiting courier"
            : courierUnconfirmed
              ? "Out for delivery"
              : "With Courier",
      icon: isTakeawayOrDineIn ? Utensils : Bike,
    },
    {
      stage: 4,
      title: isDineIn ? "Served" : isTakeawayOrDineIn ? "Collected" : "Delivered",
      sub: "Order complete",
      icon: PartyPopper,
    },
  ];

  return (
    <div className="space-y-5 rounded-3xl border border-divider bg-surface p-5 shadow-lg">
      {/* Tracker Status Banner & ETA */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 basis-[12rem]">
          <span className="mb-1 block type-label-medium text-primary-text">Order progress</span>
          <h2 className="type-headline-medium flex flex-wrap items-center gap-2 text-text">
            <span>{stageName}</span>
          </h2>
          <p className="mt-1 text-sm leading-relaxed text-text-secondary">{description}</p>
          {/* Stage changes are announced here; silent on first mount so the
              page title is not double-spoken. */}
          <p role="status" aria-live="polite" aria-atomic="true" className="sr-only">
            {stageAnnouncement}
          </p>
        </div>

        {isDelivered ? (
          <div className="shrink-0 rounded-2xl border border-success/30 bg-success/10 px-3.5 py-2 text-right">
            <span className="block type-label-medium text-text-secondary">Order status</span>
            <span className="text-sm font-semibold tabular-nums text-success">Complete</span>
          </div>
        ) : etaMinutes == null ? (
          // No estimate on the order — say so rather than inventing a countdown.
          <div className="shrink-0 rounded-2xl border border-divider bg-bg-secondary px-3.5 py-2 text-right">
            <span className="block type-label-medium text-text-secondary">Estimated ETA</span>
            <span className="text-sm font-medium text-text-secondary">Estimate unavailable</span>
          </div>
        ) : (
          <div className="shrink-0 rounded-2xl border border-accent/30 bg-accent/10 px-3.5 py-2 text-right">
            <span className="block type-label-medium text-text-secondary">Estimated ETA</span>
            <span className="flex items-center gap-1 text-sm font-semibold tabular-nums text-accent-text">
              <Clock className="h-3.5 w-3.5 shrink-0" aria-hidden />
              <span>
                {etaMinutes > 0
                  ? `${etaMinutes} mins`
                  : etaMinutes < 0
                    ? `Overdue by ${Math.abs(etaMinutes)} min`
                    : "Due now"}
              </span>
            </span>
          </div>
        )}
      </div>

      {/* 4-Stage Stepper Progress Bar */}
      <div className="relative pt-2">
        {/* Background connector bar */}
        <div className="absolute left-6 right-6 top-[26px] -z-0 h-1 rounded-full bg-divider" />

        {/* Active progress fill — empty while no stage is current (unpaid).
            The track is inset 24px each side, so its width is (100% - 48px);
            the fill is that fraction, not a percentage multiplied by a length
            (which is invalid CSS and painted nothing). */}
        <div
          className="absolute left-6 top-[26px] -z-0 h-1 rounded-full bg-primary transition-all duration-500"
          style={{
            width: `calc(${((Math.max(0, displayStage - 1) / 3) * 100).toFixed(2)}% - ${(
              (Math.max(0, displayStage - 1) / 3) *
              48
            ).toFixed(2)}px)`,
          }}
        />

        <div className="relative z-10 grid grid-cols-4 gap-2">
          {steps.map((step) => {
            const isCompleted = displayStage > 0 && step.stage < displayStage;
            const isActive = displayStage > 0 && step.stage === displayStage;
            const Icon = step.icon;

            return (
              <div
                key={step.stage}
                className="group flex flex-col items-center text-center"
                aria-current={isActive ? "step" : undefined}
              >
                <div
                  className={`flex h-9 w-9 items-center justify-center rounded-full border transition-all duration-300 ${
                    isCompleted
                      ? "border-primary bg-primary text-primary-foreground shadow-xs"
                      : isActive
                        ? "scale-110 border-accent bg-accent text-accent-foreground shadow-md"
                        : "border-divider bg-bg-secondary text-text-secondary"
                  }`}
                >
                  <Icon className="h-4 w-4" aria-hidden />
                </div>
                <span
                  className={`mt-2 text-sm leading-tight ${
                    isActive
                      ? "font-semibold text-text"
                      : isCompleted
                        ? "font-medium text-primary-text"
                        : "font-medium text-text-secondary"
                  }`}
                >
                  {step.title}
                </span>
                {/* Four columns on a phone: the sub-label is the one genuinely
                    space-constrained slot, so it stays at 12px rather than 14px. */}
                <span className="mt-0.5 text-xs leading-tight text-text-secondary">{step.sub}</span>
              </div>
            );
          })}
        </div>
      </div>

      {/* Developer simulation trigger — gated INSIDE the component (not just
          at the call site) so a release bundle can never render it, whatever
          prop a caller passes. `isDev()` is false for every release build. */}
      {isDev() && onAdvanceDevStatus && (
        <div className="flex items-center justify-between gap-3 border-t border-divider pt-3 text-sm text-text-secondary">
          <span className="italic">Sandbox Demo: Advance lifecycle</span>
          <button
            type="button"
            onClick={onAdvanceDevStatus}
            className="min-h-11 rounded-lg border border-divider bg-surface px-3 py-2 text-sm font-semibold text-text transition-colors hover:bg-bg-secondary cursor-pointer"
          >
            Advance stage
          </button>
        </div>
      )}
    </div>
  );
}

export default DeliveryStepTracker;
