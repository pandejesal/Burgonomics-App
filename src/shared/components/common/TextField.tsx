import * as React from "react";
import { cn } from "@/lib/utils";

interface TextFieldProps extends React.InputHTMLAttributes<HTMLInputElement> {
  label: string;
  helper?: string;
  error?: string;
  success?: boolean;
  iconLeft?: React.ReactNode;
  iconRight?: React.ReactNode;
}

export const TextField = React.forwardRef<HTMLInputElement, TextFieldProps>(
  (
    {
      label,
      helper,
      error,
      success,
      iconLeft,
      iconRight,
      id,
      className,
      "aria-describedby": ariaDescribedBy,
      "aria-invalid": ariaInvalid,
      ...rest
    },
    ref,
  ) => {
    const generatedId = React.useId();
    const inputId = id ?? generatedId;
    const helperId = `${inputId}-helper`;
    // Merge, never replace: a caller-supplied describedby (e.g. an external
    // hint/instruction node) must survive alongside the helper/error text.
    // Previously {...rest} was spread after aria-describedby, silently
    // dropping the error association whenever a caller passed one.
    const describedBy =
      [ariaDescribedBy, helper || error ? helperId : undefined].filter(Boolean).join(" ") ||
      undefined;
    const state = error ? "error" : success ? "success" : "default";
    const borderColor = {
      default: "border-divider focus-within:border-primary",
      error: "border-error",
      success: "border-success",
    }[state];
    return (
      <div className={cn("flex flex-col gap-1.5 w-full min-w-0", className)}>
        <label htmlFor={inputId} className="type-label-large text-text-secondary">
          {label}
        </label>
        <div
          className={cn(
            "text-field flex items-center gap-2 min-h-[56px] rounded-[var(--radius-medium)] border-[1.5px] bg-surface px-4 cursor-text shadow-low float-interactive",
            "transition-colors",
            borderColor,
          )}
          onClick={(e) => {
            const input = e.currentTarget.querySelector("input");
            if (input && document.activeElement !== input) {
              input.focus();
            }
          }}
        >
          {iconLeft}
          <input
            ref={ref}
            id={inputId}
            className={cn(
              "flex-1 bg-transparent outline-none focus:outline-none focus-visible:outline-none type-body-large text-text-primary placeholder:text-text-placeholder min-w-0 font-medium h-full py-4",
            )}
            {...rest}
            aria-describedby={describedBy}
            aria-invalid={error ? true : ariaInvalid}
          />
          {iconRight}
        </div>
        {(helper || error) && (
          <span
            id={helperId}
            // role="alert" so an error that appears while the field keeps
            // focus (blur/submit validation) is actually announced — a
            // describedby change alone is not reliably spoken.
            role={error ? "alert" : undefined}
            className={cn("type-caption", error ? "text-error" : "text-text-secondary")}
          >
            {error ?? helper}
          </span>
        )}
      </div>
    );
  },
);
TextField.displayName = "TextField";
