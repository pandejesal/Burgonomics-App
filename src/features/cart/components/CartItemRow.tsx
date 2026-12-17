import * as React from "react";
import { Minus, Plus, Trash2 } from "lucide-react";
import { motion, AnimatePresence } from "motion/react";
import { cn } from "@/lib/utils";
import { Text } from "@/shared/components/common/Text";
import { VegIndicator } from "@/shared/components/common/VegIndicator";
import { AppBadge } from "@/shared/components/common/AppBadge";
import { SafeImage } from "@/shared/components/common/SafeImage";
import { MENU_THUMB_VARIANT_WIDTHS, menuImageSrcSet } from "@/features/menu/services/menuImageMap";
import { formatINR } from "@/core/utils/format";
import type { CartLine } from "@/features/cart/models";
import { computeLineTotal, computeLineUnitPrice } from "@/features/cart/services/cartService";
import { HapticService } from "@/core/services/haptics";
import { AudioService } from "@/core/services/audio";

interface Props {
  line: CartLine;
  onQuantityChange: (qty: number) => void;
  onRemove: () => void;
  /** The repository write for this line is unresolved; block both steppers. */
  quantityPending?: boolean;
}

/**
 * A single cart line. Fully data-driven — image, veg indicator, and
 * modifier list all render from repository fields.
 *
 * Per-line note editing was removed: the app now collects ONE order-level
 * kitchen note (`CookingInstructionsSection`). Legacy per-line notes are
 * displayed and reviewed there instead.
 * Upgraded with premium hardware-accelerated odometer transitions and physical haptics.
 */
export const CartItemRow = React.memo(function CartItemRow({
  line,
  onQuantityChange,
  onRemove,
  quantityPending = false,
}: Props) {
  const unavailable = line.availability === "unavailable";
  const unitPrice = computeLineUnitPrice(line);
  const lineTotal = computeLineTotal(line);

  const handleDecrement = () => {
    HapticService.impact("light");
    AudioService.playClick();
    onQuantityChange(line.quantity - 1);
  };

  const handleIncrement = () => {
    HapticService.impact("medium");
    AudioService.playClick();
    onQuantityChange(line.quantity + 1);
  };

  const handleRemoveClick = () => {
    HapticService.impact("medium");
    AudioService.playClick();
    onRemove();
  };

  // 5rem (80px) thumbnail in the cart line: 96 @1x, 192 @2x, 384 @3x.
  const imageSrcSet = menuImageSrcSet(line.imageUrl, MENU_THUMB_VARIANT_WIDTHS);

  return (
    <motion.article
      layout
      animate={{
        scale: [1, 1.01, 1],
      }}
      transition={{ duration: 0.18, ease: "easeOut" }}
      aria-label={`${line.name}, quantity ${line.quantity}`}
      className={cn(
        "border-b border-divider py-5",
        "transition-opacity",
        unavailable && "opacity-60",
      )}
    >
      <div className="flex gap-4">
        <div className="h-20 w-20 flex-none overflow-hidden rounded-[var(--radius-medium)] bg-bg-secondary">
          {line.imageUrl ? (
            <SafeImage
              src={line.imageUrl}
              fallbackSrc={line.fallbackImageUrl}
              srcSet={imageSrcSet ?? undefined}
              sizes={imageSrcSet ? "80px" : undefined}
              alt={line.name}
              className="h-full w-full object-cover"
              loading="lazy"
            />
          ) : (
            <div className="grid h-full w-full place-items-center text-text-secondary">
              {typeof line.veg === "boolean" && <VegIndicator veg={line.veg} />}
            </div>
          )}
        </div>

        <div className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 items-start gap-1.5">
                {typeof line.veg === "boolean" && <VegIndicator veg={line.veg} />}
                <Text variant="titleMedium" className="min-w-0 break-words">
                  {line.name}
                </Text>
              </div>
              {line.modifiers.length > 0 && (
                <ul className="mt-0.5 space-y-0.5">
                  {line.modifiers.map((m) => (
                    <li
                      key={`${m.groupId}-${m.optionId}`}
                      className="type-caption text-text-secondary"
                    >
                      {m.groupName}: {m.name}
                      {m.priceDelta !== 0 && (
                        <span className="ml-1 text-text-secondary">
                          ({m.priceDelta > 0 ? "+" : "-"}
                          {formatINR(Math.abs(m.priceDelta))})
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              <Text variant="caption" tone="secondary" className="mt-1">
                {formatINR(unitPrice)} each
              </Text>
            </div>
            <button
              type="button"
              onClick={handleRemoveClick}
              aria-label={`Remove ${line.name}`}
              className="grid h-11 w-11 min-h-11 min-w-11 flex-none place-items-center rounded-full text-text-secondary hover:bg-bg-secondary hover:text-error transition-colors"
            >
              <Trash2 className="h-4 w-4" aria-hidden />
            </button>
          </div>

          {unavailable && (
            <div className="mt-1">
              <AppBadge tone="warning">{line.unavailableReason ?? "Unavailable"}</AppBadge>
            </div>
          )}

          {/* At 200% text the item image (5rem) plus the gap leaves the text
              column ~118px while this group's three controls need ~240px. As
              `shrink-0` it refused to give any width back and pushed "Increase
              quantity" to x 385..473 on a 390px viewport (measured). Letting it
              shrink and wrap its own controls drops the minimum to a single
              88px control, which fits. */}
          <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
            <div
              role="group"
              aria-label={`Quantity for ${line.name}`}
              className="inline-flex min-w-0 max-w-full flex-wrap items-center rounded-lg border border-divider overflow-hidden"
            >
              <button
                type="button"
                aria-label="Decrease quantity"
                onClick={handleDecrement}
                disabled={unavailable || quantityPending}
                className="grid h-11 w-11 place-items-center rounded-lg text-primary-text hover:bg-bg-secondary transition-colors disabled:opacity-40 active:scale-95"
              >
                <Minus className="h-4 w-4" aria-hidden />
              </button>
              <div className="relative h-11 min-w-8 overflow-hidden flex items-center justify-center">
                <AnimatePresence mode="popLayout" initial={false}>
                  <motion.span
                    key={line.quantity}
                    initial={{ y: 12, opacity: 0 }}
                    animate={{ y: 0, opacity: 1 }}
                    exit={{ y: -12, opacity: 0 }}
                    transition={{ duration: 0.16, ease: "easeOut" }}
                    className="absolute font-bold text-center text-sm tabular-nums"
                    aria-live="polite"
                  >
                    {line.quantity}
                  </motion.span>
                </AnimatePresence>
              </div>
              <button
                type="button"
                aria-label="Increase quantity"
                onClick={handleIncrement}
                disabled={unavailable || quantityPending}
                className="grid h-11 w-11 place-items-center rounded-lg text-primary-text hover:bg-bg-secondary transition-colors disabled:opacity-40 active:scale-95"
              >
                <Plus className="h-4 w-4" aria-hidden />
              </button>
            </div>
            <Text variant="titleMedium" className="whitespace-nowrap">
              {formatINR(lineTotal)}
            </Text>
          </div>
        </div>
      </div>
    </motion.article>
  );
});
