import * as React from "react";
import { Search, X } from "lucide-react";
import { cn } from "@/lib/utils";

interface SearchBarProps extends React.InputHTMLAttributes<HTMLInputElement> {
  /**
   * Renders an in-field clear button (with an accessible name) while the
   * controlled value is non-empty. Never forwarded to the DOM input.
   */
  onClear?: () => void;
}

export const SearchBar = React.forwardRef<HTMLInputElement, SearchBarProps>(
  ({ className, onClear, value, ...rest }, ref) => {
    const showClear = Boolean(onClear) && typeof value === "string" && value.length > 0;

    return (
      <label
        className={cn(
          "flex h-12 items-center gap-2 rounded-full border border-divider bg-surface px-4",
          "focus-within:border-primary transition-colors",
          className,
        )}
      >
        <Search className="h-5 w-5 shrink-0 text-text-secondary" aria-hidden />
        <input
          ref={ref}
          type="search"
          value={value}
          className="min-w-0 flex-1 bg-transparent outline-none text-base placeholder:text-text-placeholder"
          {...rest}
        />
        {showClear && (
          <button
            type="button"
            onClick={onClear}
            aria-label="Clear search"
            className="grid h-11 w-11 shrink-0 place-items-center rounded-full text-text-secondary transition-colors hover:bg-bg-secondary"
          >
            <X className="h-4 w-4" aria-hidden />
          </button>
        )}
      </label>
    );
  },
);
SearchBar.displayName = "SearchBar";
