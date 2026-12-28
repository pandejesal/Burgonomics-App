/**
 * Home feature domain models. Repositories map wire DTOs into these
 * shapes; UI code consumes these exclusively.
 */
import type { MenuCategory, MenuItem } from "@/features/menu/services/menuService";
import type { Offer } from "@/features/offers/models";

export type { MenuCategory, MenuItem, Offer };

export interface Banner {
  id: string;
  title: string;
  subtitle: string;
  ctaLabel: string;
  ctaHref: string;
  /** Tailwind gradient utility classes for the background. */
  gradient: string;
  /** Emoji / short label rendered as a decorative visual placeholder. */
  visual: string;
  /** Optional premium background or hero image. */
  imageUrl?: string;
  fallbackImageUrl?: string;
}

export interface Combo {
  id: string;
  /** Canonical menu product backing this meal; never inferred from an ID prefix. */
  productId?: string;
  name: string;
  description: string;
  price: number;
  originalPrice: number;
  visual: string;
  gradient: string;
  imageUrl?: string;
  fallbackImageUrl?: string;
}

export interface RecommendationItem extends MenuItem {
  reason?: string;
}

export interface QuickReorderItem {
  id: string;
  orderId: string;
  title: string;
  subtitle: string;
  /**
   * Order total, or null when the order document carried no readable total.
   * Render "Total unavailable" for null — never ₹0, which would claim the
   * order was free (a genuine zero total stays `0`).
   */
  total: number | null;
  /**
   * Ready-made display label for `total` ("₹499.00" or "Total unavailable").
   * Optional only so legacy/persisted fixtures stay valid; `getQuickReorder`
   * always populates it.
   */
  totalLabel?: string;
  /**
   * ISO placement time, or null when the order document carried no parseable
   * date. Render no time for null — never synthesise "just now" from now().
   */
  placedAt: string | null;
}

export interface HomeBundle {
  banners: Banner[];
  categories: MenuCategory[];
  featuredOffers: Offer[];
  bestSellers: MenuItem[];
  popularCombos: Combo[];
  recommendations: RecommendationItem[];
  /**
   * @deprecated Home no longer loads reorder history. Always empty; the field
   * survives only so persisted/consumer shapes keep type-checking. Reordering
   * lives on the empty cart (authenticated, bounded read).
   */
  quickReorder: QuickReorderItem[];
  /** Non-catalog rendered sections whose reads failed (banners / category images). */
  degradedSections?: Array<"banners" | "categories">;
}
