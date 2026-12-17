import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ShoppingBag,
  ArrowLeft,
  Clock,
  ShieldCheck,
  Plus,
  Minus,
  Check,
  ImageOff,
} from "lucide-react";
import { toast } from "sonner";
import { HapticService } from "@/core/services/haptics";
import { toUserMessage } from "@/core/errors/userMessages";

import { AppShell } from "@/shared/layouts/AppShell";
import { SafeImage } from "@/shared/components/common/SafeImage";
import { MENU_CARD_VARIANT_WIDTHS, menuImageSrcSet } from "@/features/menu/services/menuImageMap";
import { VegIndicator } from "@/shared/components/common/VegIndicator";
import { EmptyState } from "@/shared/components/feedback/EmptyState";
import { FailureState } from "@/shared/components/feedback/FailureState";
import { Skeleton } from "@/shared/components/feedback/Skeleton";

import { useStoreSelection } from "@/features/stores/state/storeStore";
import { cartRepository } from "@/features/cart/repositories/CartRepository";
import { menuRepository } from "@/features/menu/repositories/MenuRepository";
import { useMenuStore } from "@/features/menu/state/menuStore";
import type { Product, ProductDetails, CustomizationGroup } from "@/features/menu/models";
import type { CartModifier } from "@/features/cart/models";
import { formatINR } from "@/core/utils/format";
import { GST_EXCLUSIVE_PRICE_NOTE } from "@/shared/pricing/gstDisclosure";
import { cn } from "@/lib/utils";
import {
  ModifierGroupSelector,
  type ModifierSelections,
} from "@/features/menu/components/ModifierGroupSelector";
import { NutritionAllergenPanel } from "@/features/menu/components/NutritionAllergenPanel";
import {
  defaultSelections,
  isSelectionValid,
  unitPriceFor,
} from "@/features/menu/utils/customizerSelection";

export const Route = createFileRoute("/menu/product/$productId")({
  head: () => ({
    meta: [
      { title: "Product Details - Burgonomics" },
      {
        name: "description",
        content: "View product details, prices and customization options at Burgonomics.",
      },
    ],
  }),
  component: ProductPage,
});

interface State {
  status: "loading" | "ready" | "error" | "notfound";
  /** The `$productId` this state belongs to — guards against stale render. */
  loadedFor?: string;
  error?: string;
  product?: ProductDetails;
  related: Product[];
}

function ProductPage() {
  const { productId } = Route.useParams();
  const navigate = useNavigate();
  const store = useStoreSelection((s) => s.activeStore);

  const pushRecentlyViewed = useMenuStore((s) => s.pushRecentlyViewed);

  const [state, setState] = useState<State>({
    status: "loading",
    related: [],
  });
  const [qty, setQty] = useState(1);
  const [activeImage, setActiveImage] = useState(0);
  // Double-tap guard (mirrors BestSellerCard's busy state): the CTA is
  // disabled while an add is in flight AND a ref fences same-tick double
  // taps that land before React commits the disabled state.
  const [addingToCart, setAddingToCart] = useState(false);
  const addInFlightRef = useRef(false);

  // Customization selections
  const [selections, setSelections] = useState<ModifierSelections>({});

  // Monotonic token so a slow response for a previous `$productId` can never
  // overwrite the current one (that left the page stuck on a skeleton).
  const loadSeq = useRef(0);

  const load = async () => {
    const seq = ++loadSeq.current;
    setState((s) => ({ ...s, status: "loading", error: undefined }));
    const [pr, rr] = await Promise.all([
      menuRepository.getProduct(productId, store?.id),
      menuRepository.listRelatedProducts(productId, store?.id),
    ]);
    if (seq !== loadSeq.current) return;
    if (!pr.success) {
      setState({ status: "error", loadedFor: productId, error: pr.error.message, related: [] });
      return;
    }
    if (!pr.data) {
      setState({ status: "notfound", loadedFor: productId, related: [] });
      return;
    }
    // F9 is fixed at the menu SERVICE boundary (pure-veg catalogue clamp), so
    // the route renders what the service returned unchanged.
    const product = pr.data;
    pushRecentlyViewed(product);
    setState({
      status: "ready",
      loadedFor: productId,
      product,
      related: rr.success ? rr.data : [],
    });

    // Initialize required single-choice modifier defaults. Shared helper: it
    // only preselects an AVAILABLE option. The old `|| options[0]` chose an
    // 86ed option and let it into the cart.
    const groups: CustomizationGroup[] = pr.data.customizations || [];
    if (groups.length) {
      setSelections(defaultSelections(groups));
    }
  };

  useEffect(() => {
    // Same route, new `$productId`: reset per-product UI state so the
    // previous product's quantity, image index and modifier selections never
    // leak into the next one.
    setQty(1);
    setActiveImage(0);
    setSelections({});
    addInFlightRef.current = false;
    setAddingToCart(false);
    void load();
  }, [productId, store?.id]);

  // Rendering gate: `state` lags the route param by one commit, so without
  // this the previous product paints for a frame (and stayed visible whenever
  // the navigation was animated) — reported as "tap opens the wrong product".
  const status = state.loadedFor === productId ? state.status : "loading";

  const p = state.product;
  const groups: CustomizationGroup[] = p?.customizations || [];

  const handleToggleOption = (groupId: string, optionId: string) => {
    const group = groups.find((g) => g.id === groupId);
    if (!group) return;

    setSelections((prev) => {
      const current = prev[groupId] || [];
      if (group.selection === "single") {
        return { ...prev, [groupId]: [optionId] };
      }

      let next: string[];
      if (current.includes(optionId)) {
        next = current.filter((id) => id !== optionId);
      } else {
        next = [...current, optionId];
        if (group.maxSelect && next.length > group.maxSelect) {
          next = next.slice(-group.maxSelect);
        }
      }
      return { ...prev, [groupId]: next };
    });
  };

  // Dynamic unit price calculation. `unitPriceFor` returns null for invalid
  // money or an unavailable/unknown selection, so the CTA refuses instead of
  // showing a made-up ₹0 or ignoring a price delta.
  const computedUnitPrice = useMemo(() => {
    if (!p) return null;
    return unitPriceFor(p.price, groups, selections);
  }, [p, groups, selections]);
  const unitPrice = computedUnitPrice ?? 0;
  const priceValid = computedUnitPrice !== null;

  const totalPrice = unitPrice * qty;

  const isValidationPassed = useMemo(() => {
    if (!priceValid) return false;
    return isSelectionValid(groups, selections);
  }, [groups, selections, priceValid]);

  if (status === "loading") {
    return (
      <AppShell title="Product" backTo="/menu" showTabs={false} showTopBar={false}>
        <div className="p-4 space-y-4 max-w-[560px] mx-auto">
          <Skeleton className="aspect-video w-full rounded-3xl" />
          <Skeleton className="h-8 w-3/4 rounded-xl" />
          <Skeleton className="h-4 w-1/2 rounded-lg" />
          <Skeleton className="h-24 w-full rounded-2xl" />
        </div>
      </AppShell>
    );
  }

  if (status === "error") {
    return (
      <AppShell title="Product" backTo="/menu" showTabs={false}>
        <FailureState title="We couldn't load this product" message={state.error} onRetry={load} />
      </AppShell>
    );
  }

  if (status === "notfound" || !p) {
    return (
      <AppShell title="Product" backTo="/menu" showTabs={false}>
        <EmptyState
          title="Product not available"
          description="This product is not currently available at your selected store."
          actionLabel="Back to menu"
          onAction={() => navigate({ to: "/menu" })}
        />
      </AppShell>
    );
  }

  const images = p.imageUrls && p.imageUrls.length ? p.imageUrls : p.imageUrl ? [p.imageUrl] : [];
  // Hero photo: the page body is capped at 560px and the photo runs edge to
  // edge below that, so 384 covers a phone-width 1x render and 768 the retina
  // or desktop one. Falling back to the plain `src` stays SafeImage's job.
  const heroSrcSet = menuImageSrcSet(images[activeImage], MENU_CARD_VARIANT_WIDTHS);
  const disabled = p.inStock === false;

  const handleAddToCart = async () => {
    if (addInFlightRef.current) return;
    if (!store) {
      toast.error("Please select a store first");
      return;
    }

    // Belt-and-braces behind the disabled CTA: an 86ed product must never
    // reach the cart, even if the button state raced a menu refresh.
    if (p.inStock === false) {
      toast.error(`${p.name} is out of stock right now.`);
      return;
    }

    if (!isValidationPassed) {
      toast.error("Please select all required options");
      return;
    }

    void HapticService.impact("medium");

    const modifiersList: CartModifier[] = [];
    groups.forEach((g) => {
      const selected = selections[g.id] || [];
      selected.forEach((optId) => {
        const opt = g.options.find((o) => o.id === optId);
        if (opt) {
          modifiersList.push({
            groupId: g.id,
            groupName: g.name,
            optionId: opt.id,
            name: opt.name,
            priceDelta: opt.priceDelta || 0,
          });
        }
      });
    });

    addInFlightRef.current = true;
    setAddingToCart(true);
    try {
      const res = await cartRepository.addItem({
        storeId: store.id,
        productId: p.id,
        name: p.name,
        unitPrice,
        quantity: qty,
        veg: p.veg,
        imageUrl: p.imageUrl ?? (p.imageUrls && p.imageUrls[0]),
        fallbackImageUrl: p.fallbackImageUrl,
        modifiers: modifiersList.length ? modifiersList : undefined,
      });
      if (!res.success) {
        toast.error("Couldn't add to cart", {
          description: toUserMessage(res),
        });
        return;
      }

      // No success toast: /menu shows FloatingCartBar, which confirms the add.
      void navigate({ to: "/menu" });
    } finally {
      addInFlightRef.current = false;
      setAddingToCart(false);
    }
  };

  return (
    <AppShell
      title={p.name}
      backTo="/menu"
      showTabs={false}
      showTopBar={false}
      bottomSlot={
        <div className="fixed inset-x-0 bottom-0 z-40 border-t border-divider bg-surface/95 backdrop-blur-md p-4 pb-[calc(1rem+env(safe-area-inset-bottom,0px))] shadow-2xl">
          <div className="mx-auto flex max-w-[560px] items-center justify-between gap-3">
            {/* Quantity Stepper (mirrors QuantityStepper: grouped, live, 44px) */}
            <div
              role="group"
              aria-label={`Quantity for ${p.name}`}
              className="flex shrink-0 items-center rounded-xl bg-bg-secondary border border-divider"
            >
              <button
                type="button"
                onClick={() => {
                  void HapticService.impact("light");
                  setQty((q) => Math.max(1, q - 1));
                }}
                disabled={qty <= 1}
                aria-label="Decrease quantity"
                className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-text hover:bg-surface active:scale-90 transition disabled:opacity-30 cursor-pointer"
              >
                <Minus className="h-4 w-4" />
              </button>
              <span
                aria-live="polite"
                className="w-8 min-w-8 shrink-0 text-center text-xs font-black font-mono tabular-nums text-text"
              >
                {qty}
              </span>
              <button
                type="button"
                onClick={() => {
                  void HapticService.impact("light");
                  setQty((q) => Math.min(99, q + 1));
                }}
                disabled={qty >= 99}
                aria-label="Increase quantity"
                className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-text hover:bg-surface active:scale-90 transition cursor-pointer disabled:opacity-30 disabled:cursor-not-allowed"
              >
                <Plus className="h-4 w-4" />
              </button>
            </div>

            {/* Add to Cart CTA */}
            <button
              type="button"
              disabled={disabled || !isValidationPassed || addingToCart}
              aria-busy={addingToCart || undefined}
              onClick={handleAddToCart}
              className={cn(
                "flex flex-1 items-center justify-between rounded-xl px-5 py-3.5 text-accent-foreground shadow-lg transition-all active:scale-[0.98] cursor-pointer",
                disabled || !isValidationPassed || addingToCart
                  ? "bg-zinc-700 opacity-60 cursor-not-allowed"
                  : "bg-accent hover:bg-[var(--accent-hover)] dark:bg-[var(--accent-hover)]",
              )}
            >
              <span className="flex items-center gap-2 text-xs font-extrabold uppercase tracking-wide">
                <ShoppingBag className="h-4 w-4" />
                <span>
                  {disabled
                    ? "Sold Out"
                    : addingToCart
                      ? "Adding…"
                      : isValidationPassed
                        ? "Add To Cart"
                        : "Choose Required Options"}
                </span>
              </span>
              <span className="font-mono text-sm font-black">{formatINR(totalPrice)}</span>
            </button>
          </div>
        </div>
      }
    >
      <div className="mx-auto max-w-[560px] pb-32">
        {/* Top Floating Nav Bar */}
        <div className="sticky top-0 z-30 flex items-center justify-between p-4 bg-gradient-to-b from-black/40 to-transparent pointer-events-none">
          <button
            type="button"
            onClick={() => void navigate({ to: "/menu" })}
            aria-label="Back to menu"
            className="pointer-events-auto flex h-11 w-11 min-h-11 min-w-11 items-center justify-center rounded-full bg-surface/90 text-text shadow-md backdrop-blur-sm active:scale-95 transition cursor-pointer border border-divider"
          >
            <ArrowLeft className="h-5 w-5" />
          </button>
        </div>

        {/* Hero Photo */}
        <div className="-mt-16 relative aspect-[4/3] w-full overflow-hidden bg-bg-secondary rounded-b-3xl">
          {images.length ? (
            <SafeImage
              src={images[activeImage]}
              fallbackSrc={p.fallbackImageUrl}
              srcSet={heroSrcSet ?? undefined}
              sizes={heroSrcSet ? "(min-width: 560px) 560px, 100vw" : undefined}
              alt={p.name}
              className="h-full w-full object-cover"
            />
          ) : (
            // No photo is a stable fact, not a loading state: a static
            // placeholder instead of an infinitely-pulsing skeleton.
            <div className="flex h-full w-full flex-col items-center justify-center gap-2 bg-bg-secondary text-text-secondary">
              <ImageOff className="h-10 w-10" aria-hidden />
              <span className="text-sm font-medium">No image available</span>
            </div>
          )}

          {/* Only label dietary status when the catalog establishes it. */}
          {typeof p.veg === "boolean" && (
            <div className="absolute bottom-4 left-4 z-10 flex items-center gap-1.5 rounded-full bg-surface/95 px-3 py-1 shadow-md backdrop-blur-sm border border-divider">
              <VegIndicator veg={p.veg} />
              <span
                className={cn(
                  "text-xs font-bold tracking-wider",
                  p.veg
                    ? "text-emerald-800 dark:text-emerald-400"
                    : "text-red-800 dark:text-red-400",
                )}
              >
                {p.veg ? "100% PURE VEG" : "NON-VEG"}
              </span>
            </div>
          )}

          {disabled && (
            <div className="absolute inset-0 bg-black/60 backdrop-blur-[2px] flex items-center justify-center">
              <span className="px-4 py-2 rounded-xl bg-zinc-900 border border-zinc-700 text-zinc-300 text-sm font-black uppercase tracking-wider shadow-lg">
                {p.unavailableReason ?? "Sold Out"}
              </span>
            </div>
          )}
        </div>

        {/* Product Details & Modifiers */}
        <div className="p-4 space-y-6">
          {/* Header */}
          <div className="flex items-start justify-between gap-3">
            <div>
              <h1 className="text-2xl font-black text-text leading-tight">{p.name}</h1>
              {p.description ? (
                <p className="mt-1 text-xs text-text-secondary leading-relaxed">{p.description}</p>
              ) : null}
            </div>
            <div className="shrink-0 text-right">
              <span className="font-mono text-xl font-black text-[#0E4825] dark:text-[#4ADE80]">
                {formatINR(p.price)}
              </span>
              {typeof p.compareAtPrice === "number" && p.compareAtPrice > p.price ? (
                <p className="text-sm text-text-secondary">
                  <span className="line-through">{formatINR(p.compareAtPrice)}</span>{" "}
                  <span className="font-semibold text-accent-text">
                    {Math.round(((p.compareAtPrice - p.price) / p.compareAtPrice) * 100)}% OFF
                  </span>
                </p>
              ) : (
                <p className="text-sm text-text-secondary">Base price</p>
              )}
              {/* GST is exclusive: the listed price is never the final payable. */}
              <p
                data-testid="product-gst-note"
                className="mt-1 text-xs leading-snug text-text-secondary"
              >
                {GST_EXCLUSIVE_PRICE_NOTE}
              </p>
            </div>
          </div>

          {/* Key Attributes Pills — only claims backed by the product doc */}
          <div className="flex flex-wrap gap-2">
            {p.badges?.map((badge) => (
              <span
                key={badge.id}
                className="inline-flex items-center gap-1 rounded-full bg-accent/10 border border-accent/30 px-3 py-1 text-sm font-semibold text-accent-text"
              >
                {badge.label}
              </span>
            ))}
            {typeof p.prepTimeMinutes === "number" && p.prepTimeMinutes > 0 && (
              <span className="inline-flex items-center gap-1 rounded-full bg-bg-secondary border border-divider px-3 py-1 text-xs font-medium text-text">
                <Clock className="h-3.5 w-3.5 text-[#0E4825]" />
                <span>Prep: {p.prepTimeMinutes} mins</span>
              </span>
            )}
            {p.veg === true && (
              <span className="inline-flex items-center gap-1 rounded-full bg-bg-secondary border border-divider px-3 py-1 text-xs font-medium text-text">
                <ShieldCheck className="h-3.5 w-3.5 text-emerald-600" />
                <span>100% Vegetarian Kitchen</span>
              </span>
            )}
          </div>

          {/* Nutrition & Allergen Transparency — real product data only */}
          <NutritionAllergenPanel veg={p.veg} nutrition={p.nutrition} />

          {/* Interactive Modifier Groups */}
          {groups.map((group) => (
            <ModifierGroupSelector
              key={group.id}
              group={group}
              selectedOptionIds={selections[group.id] || []}
              onToggleOption={handleToggleOption}
            />
          ))}
        </div>
      </div>
    </AppShell>
  );
}
