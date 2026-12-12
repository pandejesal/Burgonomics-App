import * as React from "react";
import { Sparkles, Tag, Check, Copy } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { HapticService } from "@/core/services/haptics";
import type { Offer } from "../models";

interface BOGOBannerProps {
  /** Server-stated offer to render. Its title/description/label/terms win. */
  offer?: Offer | null;
  code?: string;
  /** Server-stated copy. Rendered only when supplied — never invented here. */
  title?: string;
  description?: string;
  label?: string;
  termsAndConditions?: string[];
  onApplyCode?: (code: string) => void;
  className?: string;
}

/**
 * Offer banner. Every word on it comes from the server offer (or explicit
 * props sourced from it): this component states no pairing terms,
 * quantities, or free-item rules of its own, and defaults to no code.
 */
export function BOGOBanner({
  offer,
  code,
  title,
  description,
  label,
  termsAndConditions,
  onApplyCode,
  className,
}: BOGOBannerProps) {
  const [copied, setCopied] = React.useState(false);

  const resolvedCode = offer?.code ?? code;
  const resolvedTitle = title ?? offer?.title;
  const resolvedDescription = description ?? offer?.description;
  const resolvedLabel = label ?? offer?.discount?.label;
  const resolvedTerms = termsAndConditions ?? offer?.termsAndConditions;

  // Nothing server-stated to show: render nothing rather than an empty
  // banner or any locally invented promotional copy.
  if (
    !resolvedCode &&
    !resolvedTitle &&
    !resolvedDescription &&
    !resolvedLabel &&
    !(resolvedTerms && resolvedTerms.length > 0)
  ) {
    return null;
  }

  const handleCopy = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!resolvedCode) return;
    void HapticService.impact("light");
    const markCopied = () => {
      setCopied(true);
      toast.success(`Coupon code ${resolvedCode} copied!`);
      setTimeout(() => setCopied(false), 2000);
    };
    // Clipboard can be unavailable (insecure context, denied permission). Only
    // claim success once the write actually resolves.
    if (!navigator.clipboard?.writeText) {
      toast.error(`Copy didn't work — the code is ${resolvedCode}`);
      return;
    }
    void navigator.clipboard.writeText(resolvedCode).then(markCopied, () => {
      toast.error(`Copy didn't work — the code is ${resolvedCode}`);
    });
  };

  return (
    <div
      className={cn(
        "relative select-none overflow-hidden rounded-2xl border border-primary bg-primary p-5 text-primary-foreground shadow-lg",
        className,
      )}
    >
      <div className="flex flex-col gap-4">
        {/* Server-stated badge, when the offer carries one */}
        {resolvedLabel && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1 rounded-full border border-white/25 bg-white/10 px-2.5 py-1 text-sm font-semibold text-primary-foreground backdrop-blur-md">
              <Sparkles className="h-3.5 w-3.5" aria-hidden />
              <span>{resolvedLabel}</span>
            </span>
          </div>
        )}

        {(resolvedTitle || resolvedDescription) && (
          <div>
            {resolvedTitle && (
              <h2 className="type-headline-large leading-tight text-primary-foreground">
                {resolvedTitle}
              </h2>
            )}
            {resolvedDescription && (
              <p className="mt-1 text-base leading-relaxed text-primary-foreground/85">
                {resolvedDescription}
              </p>
            )}
          </div>
        )}

        {resolvedTerms && resolvedTerms.length > 0 && (
          <ul className="list-disc space-y-1 pl-5 text-sm leading-relaxed text-primary-foreground/85">
            {resolvedTerms.map((term, i) => (
              <li key={i}>{term}</li>
            ))}
          </ul>
        )}

        {/* Bottom Action Row */}
        {resolvedCode && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/15 pt-3">
            <button
              type="button"
              onClick={handleCopy}
              className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-white/25 bg-black/30 px-3 py-2 text-sm font-semibold text-primary-foreground transition-colors hover:bg-black/45 cursor-pointer"
            >
              <Tag className="h-3.5 w-3.5" aria-hidden />
              <span>{resolvedCode}</span>
              {copied ? (
                <Check className="h-3.5 w-3.5 text-success" aria-hidden />
              ) : (
                <Copy className="h-3.5 w-3.5 text-primary-foreground/70" aria-hidden />
              )}
            </button>

            {onApplyCode && (
              <button
                type="button"
                onClick={() => onApplyCode(resolvedCode)}
                className="min-h-11 rounded-xl bg-primary-foreground px-4 py-2 text-sm font-semibold text-primary-text shadow-xs transition-colors hover:bg-primary-foreground/90 cursor-pointer"
              >
                Apply to cart
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export default BOGOBanner;
