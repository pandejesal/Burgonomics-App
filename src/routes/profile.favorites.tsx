import * as React from "react";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { Heart, Trash2, Plus, Loader2 } from "lucide-react";
import { ProtectedRoute } from "@/features/auth/components/ProtectedRoute";
import { AppShell } from "@/shared/layouts/AppShell";
import { EmptyState } from "@/shared/components/feedback/EmptyState";
import { AppCard } from "@/shared/components/common/AppCard";
import { Text } from "@/shared/components/common/Text";
import { SafeImage } from "@/shared/components/common/SafeImage";
import { MENU_THUMB_VARIANT_WIDTHS, menuImageSrcSet } from "@/features/menu/services/menuImageMap";
import { cn } from "@/lib/utils";
import { useFavoritesStore } from "@/features/favorites/state/favoritesStore";
import { favoritesRepository } from "@/features/favorites/repositories/FavoritesRepository";
import { cartRepository } from "@/features/cart/repositories/CartRepository";
import { menuRepository } from "@/features/menu/repositories/MenuRepository";
import { useStoreSelection } from "@/features/stores/state/storeStore";
import { HapticService } from "@/core/services/haptics";
import { toUserMessage } from "@/core/errors/userMessages";
import { GST_EXCLUSIVE_PRICE_NOTE } from "@/shared/pricing/gstDisclosure";
import type { FavoriteKind, Favorite } from "@/features/favorites/models";
import { toast } from "sonner";

export const Route = createFileRoute("/profile/favorites")({
  head: () => ({
    meta: [
      { title: "Your Favourites — Burgonomics" },
      { name: "description", content: "Your saved products, combos and categories." },
    ],
  }),
  component: Page,
});

function Page() {
  return (
    <ProtectedRoute>
      <Body />
    </ProtectedRoute>
  );
}

const TABS: Array<{ id: FavoriteKind; label: string }> = [
  { id: "product", label: "Products" },
  { id: "combo", label: "Combos" },
  { id: "category", label: "Categories" },
];

/**
 * Row thumbnail for a saved item. The tile is a hard 56px box, so 96/192/384
 * covers 1x/2x/3x; without `sizes` the browser assumes 100vw and downloads the
 * full-size menu original for a 56px square. A failed candidate costs only the
 * candidates — SafeImage retries the stored URL before falling back.
 */
function FavoriteThumb({ favorite }: { favorite: Favorite }) {
  const imageSrcSet = menuImageSrcSet(favorite.imageUrl, MENU_THUMB_VARIANT_WIDTHS);
  return (
    <SafeImage
      src={favorite.imageUrl}
      fallbackSrc={favorite.fallbackImageUrl}
      srcSet={imageSrcSet ?? undefined}
      sizes={imageSrcSet ? "56px" : undefined}
      alt=""
      loading="lazy"
      decoding="async"
      className="h-full w-full object-cover"
    />
  );
}

function Body() {
  const navigate = useNavigate();
  const store = useStoreSelection((s) => s.activeStore);
  const [tab, setTab] = React.useState<FavoriteKind>("product");
  const [query, setQuery] = React.useState("");
  // W8-R1-F2: one quick-add at a time, tracked per favourite. The ref is the
  // synchronous guard (two clicks in the same tick both see `null` state), the
  // state id drives the disabled/spinner render.
  const [addingId, setAddingId] = React.useState<string | null>(null);
  const inFlightRef = React.useRef<string | null>(null);
  const all = useFavoritesStore((s) => s.items).filter((f) => f.kind === tab);
  const items = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return all;
    return all.filter((f) => f.name.toLowerCase().includes(q));
  }, [all, query]);

  const handleQuickAdd = async (fav: Favorite) => {
    if (inFlightRef.current !== null) return;
    inFlightRef.current = fav.id;
    setAddingId(fav.id);
    try {
      if (!store) {
        toast.error("Please select a store first");
        return;
      }
      void HapticService.impact("light");

      // Purchasing eligibility and price truth come ONLY from the store-scoped
      // live catalog (the products list is restId-filtered to this store). The
      // stored `priceLabel` is display metadata from the day the favourite was
      // saved — it never decides eligibility or the charged price, and no
      // single-product lookup is used here because that getter is not
      // store-scoped (a cross-outlet favourite would otherwise resolve another
      // branch's document and read as "verified").
      const catalogRes = await menuRepository.listProducts(store.id, undefined, 1, 1000);
      const product = catalogRes.success
        ? catalogRes.data.items.find((p) => p.id === fav.refId)
        : null;
      if (!product || product.inStock !== true || !(product.price > 0)) {
        toast.error(`${fav.name} is not available right now — please add it from the menu.`);
        return;
      }

      const veg = product.veg ?? fav.kind === "product";
      const imageUrl = product.imageUrl ?? fav.imageUrl;
      const fallbackImageUrl = product.fallbackImageUrl ?? fav.fallbackImageUrl;

      // A customizable favourite must go through the product page: quick-adding
      // it here would skip required size/modifier choices and charge the base
      // price for an incomplete item.
      if (product.customizable) {
        void navigate({ to: "/menu/product/$productId", params: { productId: fav.refId } });
        return;
      }

      const res = await cartRepository.addItem({
        storeId: store.id,
        productId: fav.refId,
        name: fav.name,
        unitPrice: product.price,
        quantity: 1,
        veg,
        imageUrl,
        fallbackImageUrl,
      });
      if (!res.success) {
        toast.error("Couldn't add to cart", {
          description: toUserMessage(res),
        });
        return;
      }
      toast.success(`Added ${fav.name} to basket`);
    } catch (err) {
      // A rejected catalog read or cart write must not leave the row stuck in
      // "Adding…": surface the mapped reason and release the guard in finally.
      toast.error("Couldn't add to cart", {
        description: toUserMessage(err),
      });
    } finally {
      inFlightRef.current = null;
      setAddingId(null);
    }
  };

  return (
    <AppShell title="Favourites" backTo="/profile" showTabs showTopBar>
      <div className="mx-auto max-w-[520px] space-y-4 px-4 py-4">
        {/* Category Filter Tabs */}
        <div
          role="group"
          aria-label="Favourite categories"
          className="flex gap-2 rounded-full border border-divider bg-surface p-1 shadow-xs"
        >
          {TABS.map((t) => {
            const active = tab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                aria-pressed={active}
                onClick={() => {
                  void HapticService.selection();
                  setTab(t.id);
                  // A query typed for one tab must not silently filter the next.
                  setQuery("");
                }}
                className={cn(
                  "min-h-11 flex-1 rounded-full py-2 text-sm font-semibold transition-colors cursor-pointer",
                  active
                    ? "bg-primary text-primary-foreground shadow-xs"
                    : "text-text-secondary hover:text-text",
                )}
              >
                {t.label}
              </button>
            );
          })}
        </div>

        {all.length > 0 && (
          <label className="flex h-11 items-center gap-2 rounded-full border border-divider bg-surface px-4 focus-within:border-primary shadow-xs">
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={`Search favourite ${TABS.find((t) => t.id === tab)?.label.toLowerCase()}…`}
              aria-label="Search favourites"
              className="flex-1 bg-transparent text-base font-medium text-text outline-none placeholder:text-text-placeholder"
            />
          </label>
        )}

        {items.length === 0 ? (
          all.length > 0 && query.trim() ? (
            <EmptyState
              title={`No matches for “${query.trim()}”`}
              description="Try a different search, or clear it to see all your favourites."
              actionLabel="Clear search"
              onAction={() => setQuery("")}
            />
          ) : (
            <EmptyState
              title={`No favourite ${TABS.find((t) => t.id === tab)?.label.toLowerCase()} yet`}
              description="Tap the heart on any burger or combo to save it here."
              actionLabel="Browse menu"
              onAction={() => navigate({ to: "/menu" })}
            />
          )
        ) : (
          <ul className="space-y-2.5">
            {items.map((fav) => (
              <li key={fav.id}>
                <div className="flex items-center justify-between gap-3 rounded-2xl border border-divider bg-surface p-4 shadow-xs select-none">
                  <div className="flex min-w-0 flex-1 items-center gap-3">
                    <div
                      aria-hidden
                      className="grid h-14 w-14 flex-none place-items-center overflow-hidden rounded-xl bg-primary/10 text-primary-text"
                    >
                      {fav.imageUrl ? (
                        <FavoriteThumb favorite={fav} />
                      ) : (
                        <Heart className="h-5 w-5 fill-primary/20" aria-hidden />
                      )}
                    </div>
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <h4 className="text-base font-semibold leading-snug text-text">
                          {fav.name}
                        </h4>
                      </div>
                      {fav.priceLabel && (
                        <span className="block text-sm font-semibold tabular-nums text-text">
                          {fav.priceLabel}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    {fav.kind === "product" && (
                      <button
                        type="button"
                        data-testid={`quick-add-${fav.id}`}
                        onClick={() => void handleQuickAdd(fav)}
                        disabled={addingId === fav.id}
                        aria-busy={addingId === fav.id}
                        className="flex min-h-11 items-center gap-1 rounded-xl bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground shadow-xs transition-colors hover:bg-primary-hover active:scale-95 cursor-pointer disabled:cursor-wait disabled:opacity-70"
                      >
                        {addingId === fav.id ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                        ) : (
                          <Plus className="h-3.5 w-3.5 stroke-[2.5px]" aria-hidden />
                        )}
                        <span>{addingId === fav.id ? "Adding…" : "Add"}</span>
                      </button>
                    )}

                    <button
                      type="button"
                      aria-label={`Remove ${fav.name} from favourites`}
                      onClick={async () => {
                        try {
                          const res = await favoritesRepository.remove(fav.id);
                          if (res.success) {
                            toast.success("Removed from favourites");
                          } else {
                            toast.error(`Couldn't remove ${fav.name}`, {
                              description: toUserMessage(res),
                            });
                          }
                        } catch (err) {
                          toast.error(`Couldn't remove ${fav.name}`, {
                            description: toUserMessage(err),
                          });
                        }
                      }}
                      className="grid h-11 w-11 min-h-11 min-w-11 flex-none place-items-center rounded-full text-text-secondary transition-colors hover:bg-error/10 hover:text-error cursor-pointer"
                    >
                      <Trash2 className="h-4 w-4" aria-hidden />
                    </button>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
        {/* Saved labels are menu prices, so the GST-exclusive qualifier must
            appear once here too (W6-R1-F7). */}
        {items.length > 0 && (
          <Text variant="caption" tone="secondary" className="block">
            {GST_EXCLUSIVE_PRICE_NOTE}
          </Text>
        )}
      </div>
    </AppShell>
  );
}
