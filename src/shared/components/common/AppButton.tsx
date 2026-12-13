import * as React from "react";
import { Loader2 } from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
import { cn } from "@/lib/utils";
import { HapticService } from "@/core/services/haptics";
import { AudioService } from "@/core/services/audio";
import { isIOS } from "@/shared/platform/platform";

/**
 * ButtonPrimary — design-system button per 03_Design_System §19.
 * Wraps shadcn semantics with token-based variants, loading lock, and premium haptic feedback.
 */

type Variant = "primary" | "secondary" | "outlined" | "ghost" | "danger" | "cta";
type Size = "sm" | "md" | "lg";

const variants: Record<Variant, string> = {
  primary: "bg-primary text-primary-foreground shadow-[var(--shadow-low)] hover:brightness-105",
  secondary:
    "bg-surface text-primary-text border-2 border-primary shadow-[var(--shadow-low)] hover:bg-primary/5 dark:bg-surface-elevated",
  outlined: "bg-transparent text-primary-text border-2 border-primary hover:bg-primary/5",
  ghost: "bg-transparent text-primary-text hover:bg-primary/5",
  // `--error-foreground`, not white: in the dark theme --error is #f87171 and
  // white on it is ~2.8:1. The token holds the accessible dark ink (7.6:1).
  danger: "bg-error text-[var(--error-foreground)] shadow-[var(--shadow-low)] hover:brightness-110",
  // `cta` is the strongest call to action on a screen, so it carries the
  // primary green. Orange is reserved for sparse highlights and badges.
  cta: "bg-primary text-primary-foreground shadow-[var(--shadow-brand)] hover:brightness-110",
};

const sizes: Record<Size, string> = {
  sm: "min-h-11 min-w-11 px-4 text-sm", // 44px India PlayStore a11y — hard block
  md: "min-h-[48px] px-6 text-base",
  lg: "min-h-[56px] px-8 text-base",
};

export interface AppButtonProps extends Omit<
  React.ButtonHTMLAttributes<HTMLButtonElement>,
  "children" | "onDrag" | "onDragStart" | "onDragEnd" | "onAnimationStart"
> {
  variant?: Variant;
  size?: Size;
  loading?: boolean;
  iconLeft?: React.ReactNode;
  iconRight?: React.ReactNode;
  fullWidth?: boolean;
  /** Polite announcement while loading. Defaults to "Preparing…". */
  loadingLabel?: string;
  children: React.ReactNode;
}

export const AppButton = React.forwardRef<HTMLButtonElement, AppButtonProps>(
  (
    {
      variant = "primary",
      size = "md",
      loading,
      disabled,
      iconLeft,
      iconRight,
      fullWidth,
      className,
      children,
      loadingLabel = "Preparing…",
      "aria-label": ariaLabel,
      onClick,
      ...rest
    },
    ref,
  ) => {
    const [mounted, setMounted] = React.useState(false);
    const shouldReduceMotion = useReducedMotion();

    React.useEffect(() => {
      setMounted(true);
    }, []);

    const hasReducedMotion = mounted ? shouldReduceMotion : false;
    const isDisabled = disabled || loading;
    const ios = isIOS();
    // While loading the visible label is replaced by the spinner, so keep an
    // accessible name: string children become an explicit aria-label (a
    // caller-supplied aria-label always wins), and any children are also
    // kept as sr-only text below for name-from-content computation.
    const derivedAriaLabel =
      loading && !ariaLabel && typeof children === "string" && children.trim()
        ? children
        : undefined;

    const handleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
      if (!isDisabled) {
        // Fire-and-forget: a rejected haptic promise must never gate the
        // click or the platform's native form submission that follows it.
        void HapticService.impact(variant === "primary" ? "medium" : "light").catch(() => {});
        AudioService.playClick();
      }
      onClick?.(e);
      // No synthetic submit here. A <button type="submit"> is submitted by
      // the platform's own activation behavior: the browser fires submit on
      // the button's form owner — an ancestor form or the target of a
      // form="id" attribute (sticky footers) — exactly once, and skips it
      // when onClick called e.preventDefault(). Dispatching our own submit
      // event on top double-fired onSubmit in real browsers.
    };

    return (
      <>
        <button
          ref={ref as React.Ref<HTMLButtonElement>}
          data-vaul-no-drag
          aria-label={ariaLabel ?? derivedAriaLabel}
          aria-busy={loading || undefined}
          aria-disabled={isDisabled || undefined}
          disabled={isDisabled}
          onClick={handleClick}
          className={cn(
            "inline-flex items-center justify-center gap-2 rounded-full font-semibold relative overflow-hidden touch-manipulation select-none cursor-pointer",
            // Reduced-motion users get no press scale or animated transition:
            // the scale terms below are gated on !hasReducedMotion, and the
            // unconditional scale that used to live here animated anyway.
            hasReducedMotion ? "transition-none" : "transition-all duration-200 ease-out",
            "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
            "disabled:opacity-40 disabled:pointer-events-none",
            !isDisabled &&
              !hasReducedMotion &&
              (ios ? "active:scale-[0.98]" : "active:scale-95"),
            variants[variant],
            sizes[size],
            fullWidth && "w-full",
            variant === "ghost" && "rounded-md",
            ios && !isDisabled && "active:opacity-70",
            className,
          )}
          style={{ touchAction: "manipulation" }}
          type={rest.type || "button"}
          {...rest}
        >
          {loading ? (
            <>
              <Loader2
                className={cn("h-5 w-5", !hasReducedMotion && "animate-spin")}
                aria-hidden
              />
              {/* Visually-hidden label: the spinner alone is an unnamed
                  button to AT. Keeps name-from-content for node children. */}
              <span className="sr-only">{children}</span>
            </>
          ) : (
            <>
              {iconLeft}
              <span>{children}</span>
              {iconRight}
            </>
          )}
        </button>
        {/* Sibling (not inside the button, so it does not pollute the
            button's accessible name). Always mounted so AT picks up the
            text change when loading flips, instead of missing a region
            that mounts together with its announcement. */}
        <span role="status" aria-live="polite" aria-atomic="true" className="sr-only">
          {loading ? loadingLabel : null}
        </span>
      </>
    );
  },
);
AppButton.displayName = "AppButton";
