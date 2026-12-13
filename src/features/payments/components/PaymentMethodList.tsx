import * as React from "react";
import { CreditCard, Coins, CheckCircle2, WifiOff } from "lucide-react";
import { cn } from "@/lib/utils";
import { Text } from "@/shared/components/common/Text";
import type { PaymentMethod } from "@/features/payments/models";
import { selectObservedOffline, useAppConfig } from "@/core/state/appConfigStore";
import { motion } from "motion/react";
import { toast } from "sonner";
import { useRovingRadioGroup } from "@/shared/a11y/useRovingRadioGroup";

/** The route's decision for THIS bill; the list must not recompute it. */
export interface CashEligibility {
  allowed: boolean;
  reason: string | null;
}

interface Props {
  value: PaymentMethod;
  onChange: (m: PaymentMethod) => void;
  disabled?: boolean;
  cashEligibility: CashEligibility;
}

export function PaymentMethodList({ value, onChange, disabled, cashEligibility }: Props) {
  // Observed offline — never the raw `isOnline` flag, which is also false
  // during a native cold start before the plugin has answered anything.
  const observedOffline = useAppConfig(selectObservedOffline);
  // Still unconfirmed: the plugin has not answered. PAY stays fail-closed, but
  // the copy must not claim the customer is offline.
  const onlineUnknown = useAppConfig((s) => !s.connectionStatusKnown);

  // One decision, made by the route from the real total, fulfillment and
  // quote. A null amount here would skip the branch ceiling and disagree with
  // the request boundary, so the list never derives eligibility itself.
  const cashAllowed = cashEligibility.allowed;

  // Force cash only once offline is OBSERVED and the tender is actually
  // offered. Delivery cash is never a fallback, offline or online.
  // While `disabled` (the route's busy/processing state) the selection is
  // frozen: an offline flip or eligibility change mid-payment must not
  // change the tender being processed. Both corrections re-run — and apply —
  // as soon as `disabled` lifts.
  React.useEffect(() => {
    if (!disabled && observedOffline && cashAllowed && value === "online") {
      onChange("cash");
      toast.warning("Offline Mode Active", {
        description: "Payment switched to counter cash. Pay when you collect your order.",
      });
    }
  }, [disabled, observedOffline, cashAllowed, value, onChange]);

  // A restored/stale cash choice must never stay selected on a mode that no
  // longer offers cash. The route applies the same correction at its boundary.
  React.useEffect(() => {
    if (!disabled && value === "cash" && !cashAllowed) onChange("online");
  }, [disabled, value, cashAllowed, onChange]);

  const options = [
    {
      id: "online" as const,
      title: "Pay Online",
      description: onlineUnknown
        ? "Checking connection…"
        : observedOffline
          ? cashAllowed
            ? "Requires internet connection. Please select Pay at Store / Counter."
            : (cashEligibility.reason ?? "Requires internet connection. Please pay online.")
          : cashAllowed
            ? "Fast & secure payment via UPI, Cards, NetBanking or Wallets"
            : (cashEligibility.reason ?? "Please pay online."),
      Icon: CreditCard,
      accentClass: "bg-accent/10 text-accent border-accent/20",
    },
    ...(cashAllowed
      ? [
          {
            id: "cash" as const,
            title: "Pay at Store / Counter",
            description: "Pay with cash, card, or UPI at the counter when you collect",
            Icon: Coins,
            accentClass: "bg-success/10 text-success border-success/20",
          },
        ]
      : []),
  ];

  // While unconfirmed the online option stays blocked (fail closed) but
  // the copy must not claim the customer is offline.
  const onlineBlocked = observedOffline || onlineUnknown;
  // The blocked online reason stays on the option (aria-describedby) and is
  // additionally surfaced on the group, so entering the radiogroup announces
  // the unavailable option and why even though arrows skip it.
  const onlineReasonId = "payment-option-online-reason";

  const selectOption = (id: "online" | "cash") => {
    if (disabled) return;
    if (id === "online" && onlineBlocked) {
      // Unconfirmed is not offline: never claim the customer is offline
      // before the plugin has answered (same rule as the option copy).
      toast.error(
        observedOffline ? "Offline Mode" : "Checking connection",
        observedOffline
          ? { description: "Please connect to the internet to use online payments." }
          : { description: "Still checking your connection. Please try again in a moment." },
      );
      return;
    }
    onChange(id);
  };

  // APG roving tabindex: one tab stop, arrows move `value`. A blocked online
  // option is skipped by arrows and — while unselected — stays out of the tab
  // order; its reason and click guard are unchanged.
  const { tabIndexFor, handleGroupKeyDown } = useRovingRadioGroup(
    options.map((option) => ({
      id: option.id,
      disabled: Boolean(disabled) || (option.id === "online" && onlineBlocked),
    })),
    value === "online" || value === "cash" ? value : null,
    selectOption,
  );

  return (
    <div
      role="radiogroup"
      aria-label="How would you like to pay?"
      aria-describedby={onlineBlocked ? onlineReasonId : undefined}
      className="flex flex-col gap-3"
      onKeyDown={handleGroupKeyDown}
    >
      {options.map(({ id, title, description, Icon, accentClass }) => {
        const selected = value === id;
        const isDisabledOption = id === "online" && onlineBlocked;
        // A blocked option stays focusable: a native `disabled` button leaves
        // the tab order and takes its inside reason with it, so a keyboard/SR
        // customer would lose the explanation. `aria-disabled` keeps the
        // option perceivable while the click guard below blocks selection.
        const optionBlocked = Boolean(disabled) || isDisabledOption;
        const reasonId = `payment-option-${id}-reason`;

        return (
          <motion.button
            key={id}
            id={`payment-option-${id}`}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-disabled={optionBlocked || undefined}
            aria-describedby={isDisabledOption ? reasonId : undefined}
            disabled={disabled || undefined}
            data-roving-value={id}
            tabIndex={tabIndexFor(id)}
            onClick={() => selectOption(id)}
            whileTap={{ scale: isDisabledOption ? 1 : 0.98 }}
            className={cn(
              "relative flex w-full items-start gap-4 rounded-2xl border bg-surface p-4 text-left transition-all duration-200",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              selected
                ? "border-primary bg-primary/5 shadow-sm ring-1 ring-primary/30"
                : "border-divider hover:border-primary/40 hover:bg-bg-secondary/40",
              (disabled || isDisabledOption) && "opacity-55 cursor-not-allowed",
            )}
          >
            <div
              className={cn(
                "grid h-12 w-12 shrink-0 place-items-center rounded-xl border transition-colors duration-200",
                selected
                  ? "bg-primary text-white border-primary"
                  : cn("bg-muted text-text-secondary", accentClass),
              )}
            >
              {id === "online" && observedOffline ? (
                <WifiOff className="h-6 w-6 text-warning" aria-hidden />
              ) : (
                <Icon className="h-6 w-6" aria-hidden />
              )}
            </div>

            <div className="min-w-0 flex-1 pr-6 pt-0.5">
              <div className="flex items-center gap-2">
                <Text
                  variant="titleMedium"
                  className={cn(
                    "font-semibold leading-snug",
                    selected ? "text-primary-text" : "text-text-primary",
                  )}
                >
                  {title}
                </Text>
                {id === "online" && observedOffline && (
                  <span className="inline-flex items-center gap-1 rounded bg-warning/10 px-2 py-0.5 text-sm font-semibold text-warning">
                    Offline
                  </span>
                )}
              </div>
              <Text
                variant="bodyMedium"
                tone="secondary"
                id={reasonId}
                className="mt-1 leading-relaxed"
              >
                {description}
              </Text>
            </div>

            {selected && (
              <motion.div
                initial={{ scale: 0.7, opacity: 0 }}
                animate={{ scale: 1, opacity: 1 }}
                transition={{ type: "spring", stiffness: 400, damping: 25 }}
                className="absolute right-4 top-4 text-primary"
              >
                <CheckCircle2 className="h-5 w-5 fill-current text-primary" strokeWidth={2.5} />
              </motion.div>
            )}
          </motion.button>
        );
      })}
    </div>
  );
}
