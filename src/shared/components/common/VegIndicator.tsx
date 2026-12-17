import * as React from "react";
import { cn } from "@/lib/utils";

/**
 * VegIndicator — accessible veg/non-veg icon per Design System §22.6.
 *
 * Shape carries the meaning, not colour alone (colour-blind / greyscale
 * safe): veg is a CIRCLE inside the square, non-veg is a TRIANGLE.
 */
export function VegIndicator({ veg, className }: { veg?: boolean; className?: string }) {
  if (veg === undefined || veg === null) return null;
  return (
    <span
      role="img"
      aria-label={veg ? "Vegetarian" : "Non-vegetarian"}
      data-veg={veg ? "veg" : "non-veg"}
      className={cn(
        "inline-flex h-4 w-4 items-center justify-center border-[1.5px]",
        veg ? "border-veg" : "border-nonveg",
        className,
      )}
    >
      {veg ? (
        <span className="h-1.5 w-1.5 rounded-full bg-veg" />
      ) : (
        <span
          aria-hidden
          data-testid="nonveg-triangle"
          className="h-2 w-2 bg-nonveg"
          style={{ clipPath: "polygon(50% 0%, 100% 100%, 0% 100%)" }}
        />
      )}
    </span>
  );
}
