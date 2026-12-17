import * as React from "react";
import { CreditCard, Banknote, ShieldCheck } from "lucide-react";
import { cn } from "@/lib/utils";
import { HapticService } from "@/core/services/haptics";
import { useRovingRadioGroup } from "@/shared/a11y/useRovingRadioGroup";
import type { PaymentMethod } from "@/features/payments/models";

interface PaymentMethodSelectorProps {
  selectedMethod: PaymentMethod;
  onSelectMethod: (method: PaymentMethod) => void;
  isDelivery?: boolean;
  isTakeaway?: boolean;
  className?: string;
  /**
   * Owner decision 2026-11-20: the branch decides whether cash is offered and
   * up to what order value. `null`/absent = no refusal; a string is the
   * server's own sentence, shown on a disabled option (never silently hidden —
   * a customer who expected cash needs to know why it is gone).
   */
  cashDisabledReason?: string | null;
}

export function PaymentMethodSelector({
  selectedMethod,
  onSelectMethod,
  isDelivery = true,
  isTakeaway = false,
  className,
  cashDisabledReason = null,
}: PaymentMethodSelectorProps) {
  const cashBlocked = typeof cashDisabledReason === "string" && cashDisabledReason.length > 0;
  // A blocked cash tender stays focusable: a native `disabled` button leaves
  // the tab order and takes its inside reason with it, so a keyboard/SR
  // customer would see cash disappear with no explanation. `aria-disabled`
  // keeps the option perceivable while the click guard below blocks selection.
  const cashReasonId = "payment-method-cash-reason";

  type PaymentOptionId = "online" | "cash";
  const selectOption = (id: PaymentOptionId) => {
    if (id === "cash") {
      if (cashBlocked) return;
      void HapticService.selection();
      onSelectMethod("cash");
      return;
    }
    void HapticService.selection();
    onSelectMethod("upi");
  };

  // APG roving tabindex: one tab stop, arrows move `selectedMethod`. A
  // blocked cash tender is skipped by arrows and — while unselected — stays
  // out of the tab order; its reason and click guard below are unchanged.
  const paymentOptions: { id: PaymentOptionId; disabled?: boolean }[] = [
    { id: "online" },
    { id: "cash", disabled: cashBlocked },
  ];
  const { tabIndexFor, handleGroupKeyDown } = useRovingRadioGroup(
    paymentOptions,
    selectedMethod === "cash" ? "cash" : "online",
    selectOption,
  );
  return (
    <div className={cn("space-y-3", className)}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <CreditCard
            className="h-4 w-4 shrink-0 text-primary dark:text-primary-text"
            aria-hidden
          />
          <h4 className="type-title-medium text-text-primary">Payment Method</h4>
        </div>
        {/* W5-R1-F4: a fact, not an absolute. "100% Secure Checkout" is an
            unprovable guarantee; the same wording as SecurePaymentBadge names
            who actually processes the payment. */}
        <span className="flex items-center gap-1 type-caption font-medium text-success">
          <ShieldCheck className="h-4 w-4 shrink-0" aria-hidden />
          <span>Payments processed by Razorpay</span>
        </span>
      </div>

      <div
        role="radiogroup"
        aria-label="Payment method"
        aria-describedby={cashBlocked ? cashReasonId : undefined}
        className="space-y-2.5"
        onKeyDown={handleGroupKeyDown}
      >
        {/* Razorpay Online */}
        <button
          type="button"
          role="radio"
          aria-checked={selectedMethod !== "cash"}
          data-roving-value="online"
          tabIndex={tabIndexFor("online")}
          onClick={() => selectOption("online")}
          className={cn(
            "flex min-h-[64px] w-full cursor-pointer select-none items-center justify-between gap-3 rounded-[var(--radius-large)] border p-4 text-left transition-colors",
            selectedMethod !== "cash"
              ? "border-primary bg-primary/5 ring-1 ring-primary shadow-xs"
              : "border-divider bg-surface hover:border-primary/50",
          )}
        >
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[var(--radius-medium)] border border-success/30 bg-success/10 type-caption font-semibold text-success">
              UPI
            </div>
            <div className="min-w-0 space-y-0.5">
              <p className="type-body font-semibold text-text-primary break-words">
                Razorpay Online (UPI, Cards, NetBanking)
              </p>
              <p className="type-caption text-text-secondary break-words">
                Google Pay, PhonePe, Paytm, All Major Cards
              </p>
            </div>
          </div>

          <span
            aria-hidden
            className={cn(
              "flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2 transition-colors",
              selectedMethod !== "cash"
                ? "border-primary bg-primary text-primary-foreground"
                : "border-text-secondary/60",
            )}
          >
            {selectedMethod !== "cash" && (
              <span className="h-2 w-2 rounded-full bg-primary-foreground" />
            )}
          </span>
        </button>

        {/* Cash on Delivery / Pay at Counter */}
        <button
          type="button"
          role="radio"
          aria-checked={selectedMethod === "cash"}
          aria-disabled={cashBlocked || undefined}
          aria-describedby={cashBlocked ? cashReasonId : undefined}
          data-roving-value="cash"
          tabIndex={tabIndexFor("cash")}
          onClick={() => selectOption("cash")}
          className={cn(
            "flex min-h-[64px] w-full cursor-pointer select-none items-center justify-between gap-3 rounded-[var(--radius-large)] border p-4 text-left transition-colors",
            cashBlocked && "cursor-not-allowed opacity-60",
            selectedMethod === "cash"
              ? "border-primary bg-primary/5 ring-1 ring-primary shadow-xs"
              : "border-divider bg-surface hover:border-primary/50",
          )}
        >
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[var(--radius-medium)] border border-warning/30 bg-warning/10 text-warning">
              <Banknote className="h-5 w-5" aria-hidden />
            </div>
            <div className="min-w-0 space-y-0.5">
              <p className="type-body font-semibold text-text-primary break-words">
                {isDelivery
                  ? "Cash on Delivery"
                  : isTakeaway
                    ? "Pay at Pickup Counter"
                    : "Pay at Dine-In Counter"}
              </p>
              <p id={cashReasonId} className="type-caption text-text-secondary break-words">
                {cashBlocked
                  ? cashDisabledReason
                  : "Pay in cash or via QR upon receiving your order"}
              </p>
            </div>
          </div>

          <span
            aria-hidden
            className={cn(
              "flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2 transition-colors",
              selectedMethod === "cash"
                ? "border-primary bg-primary text-primary-foreground"
                : "border-text-secondary/60",
            )}
          >
            {selectedMethod === "cash" && (
              <span className="h-2 w-2 rounded-full bg-primary-foreground" />
            )}
          </span>
        </button>
      </div>
    </div>
  );
}

export default PaymentMethodSelector;
