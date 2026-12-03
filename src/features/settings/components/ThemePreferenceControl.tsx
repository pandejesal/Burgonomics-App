import * as React from "react";
import { Monitor, Moon, Sun } from "lucide-react";
import type { ThemePreference } from "@/features/settings/models";
import { cn } from "@/lib/utils";

interface ThemeOption {
  value: ThemePreference;
  label: string;
  Icon: React.ComponentType<React.SVGProps<SVGSVGElement>>;
}

const THEME_OPTIONS: readonly ThemeOption[] = [
  { value: "system", label: "System", Icon: Monitor },
  { value: "light", label: "Light", Icon: Sun },
  { value: "dark", label: "Dark", Icon: Moon },
];

export interface ThemePreferenceControlProps {
  value: ThemePreference;
  onChange: (value: ThemePreference) => void;
  disabled?: boolean;
}

/**
 * Native radios keep the control keyboard operable and screen-reader
 * announceable without a hand-rolled roving tabindex. Each target is at least
 * 48px tall, above the 44px touch minimum.
 */
export function ThemePreferenceControl({ value, onChange, disabled }: ThemePreferenceControlProps) {
  const groupName = React.useId();

  return (
    <fieldset disabled={disabled} className="space-y-2">
      <legend className="sr-only">Theme</legend>
      <div className="grid grid-cols-3 gap-2">
        {THEME_OPTIONS.map(({ value: optionValue, label, Icon }) => {
          const selected = value === optionValue;
          return (
            <label key={optionValue} className="relative block min-h-[48px] cursor-pointer">
              <input
                type="radio"
                name={groupName}
                value={optionValue}
                checked={selected}
                onChange={() => onChange(optionValue)}
                className="peer sr-only"
              />
              <span
                className={cn(
                  "flex h-full min-h-[48px] flex-col items-center justify-center gap-1 rounded-[var(--radius-medium)] border border-border bg-surface px-2 py-2.5 type-label-large text-text-secondary transition-colors",
                  "peer-checked:border-2 peer-checked:border-primary peer-checked:bg-primary/10 peer-checked:font-semibold peer-checked:text-primary-text",
                  "peer-focus-visible:ring-2 peer-focus-visible:ring-ring peer-focus-visible:ring-offset-2 peer-focus-visible:ring-offset-background",
                  disabled && "opacity-50",
                )}
              >
                <Icon className="h-4 w-4" aria-hidden />
                {label}
              </span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}
