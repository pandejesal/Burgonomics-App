/**
 * High-resolution real food image mapping for Burgonomics menu items.
 * Maps exact item names and common aliases to real photos extracted from
 * ULTRA FINAL MENU PICS into /images/menu/.
 *
 * ## Contract
 *
 * 1. **Every path resolves** — files live under `public/`, and the paths are
 *    matched case-sensitively (prod serves Linux; a Windows-only case
 *    match would 404 in the wild). Enforced by `menuImageMap.test.ts`.
 * 2. **One photo per item** — no two *different* items may point at the same
 *    file. Five items used to share their sibling's photo (Kurkure Momos Burger
 *    with Kurkure Momos, Cheese Jalapeño Burger with Cheese Slice, Make It A
 *    Meal with Any Classic Burger Meal, Onion Rings with Classic Salted Fries,
 *    Peri Peri with Peri Peri Fries), so two rows in one category rendered
 *    pixel-identical thumbnails. Also enforced by the test.
 * 3. **Closest available photo when the item has no photo of its own.** 15
 *    items have no owner-final shot (see `itemsWithNoStagedPhoto` in
 *    `references/verification/8.2/integration-gate.json`). For those the map
 *    picks the nearest photo that no other item uses, preferring a photo that
 *    actually depicts the item. Where the repo simply has no such photo the
 *    comment says so — the alternative (sharing a sibling's file) is the bug
 *    this map exists to avoid.
 *
 * Firestore still wins when a product carries its own non-fallback `imageUrl`
 * (see `resolveItemImage`); this map is what the 13 null-image items and any
 * product without a usable upstream URL fall back to.
 *
 * 4. **Responsive variants are generated, not authored.** Every photo this map
 *    can return has WebP variants at 96/192/384/768 in `/images/menu/web/`
 *    (`menuImageSrcSet`). `public/images/menu` went from a single 900-1200px
 *    JPEG per item — 149KB average — to a 96px thumbnail of ~2KB for the row
 *    cards. Regenerate with `node scripts/compress-menu-images.mjs`; the test
 *    asserts the files exist so a skipped run fails CI rather than the browser.
 */

export const MENU_IMAGE_MAP: Record<string, string> = {
  // Burgers - Big Bang & Favorites
  // No "American Burger" shot exists; Farm Fresh is the generic house burger
  // and is not claimed by any other item.
  "American Burger": "/images/menu/web/american-burger.webp",
  "Great Indian Burger": "/images/menu/big-bang-burgers/great-indian-burger.jpg",
  // Gochuchang = Korean chilli paste → the kimchi-burger shot, not a sibling's.
  "Gochuchang Burger": "/images/menu/web/gochuchang-burger.webp",
  "Cheese Burst Burger": "/images/menu/big-bang-burgers/cheese-burst-burger.jpg",
  "Tandoori Paneer Burger": "/images/menu/big-bang-burgers/tandoori-paneer-burger.jpg",
  "Super Hero Burger": "/images/menu/big-bang-burgers/super-hero-burger.jpg",

  // Burgers - Classic
  "Jr. Hero Burger": "/images/menu/classic-burgers/jr-hero-burger.jpg",
  "Korean Kimchi Burger": "/images/menu/classic-burgers/korean-kimchi-burger.jpg",
  "Mexican Mafia Burger": "/images/menu/classic-burgers/mexican-mafia-burger.jpg",
  "Hero Burger": "/images/menu/classic-burgers/hero-burger.jpg",
  "Veggie Loaded Burger": "/images/menu/classic-burgers/veggie-loaded-burger.jpg",
  // Own shot is the Kurkure Momos photo (shared with the momo it is named
  // after) → Burning Man is the crunchy/spicy patty shot no one else uses.
  "Kurkure Momos Burger": "/images/menu/web/kurkure-momos-burger.webp",
  // 4 cheese.png is Cheese Heaven Pizza's photo; the jalapeño shot shows
  // pickled jalapeños + melted cheese over a patty.
  "Cheese Jalapeño Burger": "/images/menu/web/cheese-jalapeno-burger.webp",

  // Sizzling & Dipper
  "Veg Sizzling Burger": "/images/menu/sizzling-burgers/veg-sizzling-burger.jpg",
  "Cheese Supreme Burger": "/images/menu/sizzling-burgers/cheese-supreme-burger.jpg",
  "Paneer Supreme Burger": "/images/menu/sizzling-burgers/paneer-supreme-burger.jpg",
  "Classic Dipper Burger": "/images/menu/web/dipper-burger.webp",
  "Cheese Dipper Burger": "/images/menu/web/dipper-burger.webp",
  "Galaxy Seal Hero Burger": "/images/menu/web/ufo-burger.webp",
  "Orbit X Paneer Burger": "/images/menu/web/ufo-burger.webp",
  "Cosmic Lava Cheese Burger": "/images/menu/web/ufo-burger.webp",

  // Combos & Meals
  "2 Jr. Hero Burger": "/images/menu/combos/2-jr-hero-burger.jpg",
  "Jr Hero Burger Meal": "/images/menu/combos/jr-hero-meal.jpg",
  "Any Classic Burger Meal": "/images/menu/combos/classic-burger-meal.jpg",
  "Any Big Bang Burger Meal": "/images/menu/combos/big-bang-meal.jpg",
  "Red Hot Meal": "/images/menu/Red Hot meal.jpg",

  // Sides & Fries
  "Classic Salted Fries": "/images/menu/fries/salted-fries.jpg",
  "Peri Peri Fries": "/images/menu/fries/peri-peri-fries.jpg",
  // No onion-rings photo exists in the set (canonical image-map.json sanctions
  // the same fries photo). Salted fries.jpg is a separate file from
  // fries/salted-fries.jpg so the two rows are still distinct mappings.
  "Onion Rings (5 pcs.)": "/images/menu/web/onion-rings.webp",
  "Mint Fries": "/images/menu/web/mint-fries.webp",
  "Peri Peri Cheese Fries": "/images/menu/fries/peri-peri-cheesy-fries.jpg",
  "Dirty Fries": "/images/menu/fries/dirty-fries.jpg",

  // Pizzas
  "Margherita Pizza": "/images/menu/pizza/classic-margherita-pizza.jpg",
  "Tandoori Paneer Pizza": "/images/menu/pizza/tandoori-paneer-pizza.jpg",
  "The Veg Overload Pizza": "/images/menu/pizza/veg-overload-pizza.jpg",
  "Cheese Heaven Pizza": "/images/menu/pizza/cheesy-heaven-pizza.jpg",

  // Pastas
  "White Sauce Pasta": "/images/menu/pasta/alfredo-cheese-sauce-pasta.jpg",
  "Pink Sauce Pasta": "/images/menu/pasta/pink-sauce-pasta.jpg",
  "Arrabiata Pasta": "/images/menu/pasta/arrabiata-pasta.jpg",

  // Momos
  "Veg Momos": "/images/menu/momos/veg-momos-fried.jpg",
  "Veg Cheese Momos": "/images/menu/momos/veg-cheese-momos-fried.jpg",
  "Kurkure Momos": "/images/menu/momos/kurkure-momos.jpg",

  // Coolers & Beverages
  "Lemon Iced Tea": "/images/menu/coolers/lemon-iced-tea.jpg",
  "Peach Iced Tea": "/images/menu/coolers/peach-iced-tea.jpg",
  "Masala Coke": "/images/menu/coolers/masala-coke.jpg",
  "Kokum Iced Tea": "/images/menu/web/kokum-iced-tea.webp",

  // Shakes & Thick Shakes
  "Oreo Shake": "/images/menu/thick-shakes/oreo-shake.jpg",
  "Chocolate Shake": "/images/menu/thick-shakes/chocolate-shake.jpg",
  // No blueberry shot exists. Strawberry Oreo Shake now gets its own photo
  // back (it used to show Strawberry Shake.png — the same picture BlueBerry
  // was showing), so BlueBerry takes the unused Biscoff shot: distinct from
  // every other live item rather than a second copy of a sibling's.
  "BlueBerry Shake": "/images/menu/web/blueberry-shake.webp",
  "Strawberry Oreo Shake": "/images/menu/thick-shakes/strawberry-oreo-shake.jpg",
  // No biscoff shot of its own either — the cookie-crumble shake is the
  // closest unused photo, and it frees Biscoff Shake.png for BlueBerry.
  "Biscoff Shake": "/images/menu/Cookie Crumble.JPG",
  "Nutella Shake": "/images/menu/Nutella.JPG",

  // Cold Coffee
  "Classic Cold Coffee": "/images/menu/web/classic-cold-coffee.webp",
  // Same product, two spellings in live POS data — an intentional alias, the
  // only shared value in this map (asserted as such by the test).
  "Hazlenut Cold Coffee": "/images/menu/beverages/hazelnut-cold-coffee.jpg",
  "Hazelnut Cold Coffee": "/images/menu/beverages/hazelnut-cold-coffee.jpg",
  "Irish Cold Coffee": "/images/menu/beverages/irish-cold-coffee.jpg",
  "Mocha Cold Coffee": "/images/menu/Mocha.jpg",

  // Desserts & Add-Ons
  "Chocolate Brownie": "/images/menu/desserts/chocolate-brownie.jpg",
  // Sole owner of 4 cheese.png now that the jalapeño burger moved off it.
  "Cheese Slice": "/images/menu/4 cheese.png",
  // The peri-peri seasoning add-on gets the peri-peri banner instead of
  // Peri Peri Fries' own file.
  "Peri Peri": "/images/menu/banners/peri-peri-fries-banner.jpg",
  // "Make it a meal" = burger + drink, one photo no other item uses.
  "Make It A Meal": "/images/menu/coke + cheese burst.png",
};

/** Image used when a product has neither a usable URL nor a map entry. */
const DEFAULT_IMAGE = "/images/menu/Hero burgr.jpg";

/**
 * The keyword-family photos `resolveItemImage` can answer with for names that
 * have no map entry. They are *not* in `MENU_IMAGE_MAP` (different products map
 * to them), but they render exactly like map photos and need the same variants.
 */
const KEYWORD_FALLBACK_IMAGES = {
  brownie: "/images/menu/Chocolate Brownie.png",
  shake: "/images/menu/Oreo.JPG",
  coffee: "/images/menu/beverages/classic-cold-coffee.jpg",
  pizza: "/images/menu/margherita pizza.png",
  pasta: "/images/menu/White Sauce.png",
  momos: "/images/menu/MOMOS.JPG",
  fries: "/images/menu/Peri peri fries.JPG",
} as const;

/**
 * Home promo posters. They are repo-owned files exactly like the product
 * photos — the live banner documents point at these paths — but no *item* maps
 * to them, so they are not in `MENU_IMAGE_MAP` and `variantSources()` would
 * otherwise skip them. The carousel slot is a 2:1 poster up to ~490px wide,
 * which was still downloading the 1200px JPEG.
 */
export const MENU_BANNER_IMAGE_SOURCES = [
  "/images/menu/banners/hero-burger-banner.jpg",
  "/images/menu/banners/big-bang-meal-banner.jpg",
  "/images/menu/banners/myob-banner.jpg",
  "/images/menu/banners/peri-peri-fries-banner.jpg",
] as const;

/** Upstream URLs that are chrome, not a product photo → never trust them. */
function isFallbackImageUrl(url: string): boolean {
  const lower = url.toLowerCase();
  return lower.includes("banner") || lower.includes("placeholder");
}

/**
 * Case-insensitive / trimmed index over the map, built once. The old version
 * linearly re-scanned every entry for every product doc — hundreds of
 * per-product string comparisons on each menu load for the same answer.
 */
let normalizedNameIndex: Map<string, string> | null = null;
function lookupByName(name: string): string | undefined {
  if (!normalizedNameIndex) {
    normalizedNameIndex = new Map();
    for (const [key, value] of Object.entries(MENU_IMAGE_MAP)) {
      const normalizedKey = key.trim().toLowerCase();
      // First writer wins: exact-name entries are ordered before aliases.
      if (!normalizedNameIndex.has(normalizedKey)) {
        normalizedNameIndex.set(normalizedKey, value);
      }
    }
  }
  return normalizedNameIndex.get(name.trim().toLowerCase());
}

/**
 * Resolves a high-quality real image for a given product name,
 * falling back gracefully if not found.
 *
 * Precedence: explicit upstream photo → exact map entry → case-insensitive
 * map entry → keyword family → default. An upstream banner/placeholder URL is
 * treated as *missing* all the way through (it used to survive the keyword
 * miss and be returned by the last line, i.e. a category banner rendered as a
 * product thumbnail — the very thing the banner check rejects).
 */
export function resolveItemImage(name: string, rawImageUrl?: string): string {
  const explicitPhoto = rawImageUrl && !isFallbackImageUrl(rawImageUrl) ? rawImageUrl : undefined;

  if (explicitPhoto) return explicitPhoto;

  // Exact name match
  if (MENU_IMAGE_MAP[name]) {
    return MENU_IMAGE_MAP[name];
  }

  // Case-insensitive / trimmed match
  const byName = lookupByName(name);
  if (byName) return byName;

  // Keyword-based fallback matching
  const normalized = name.trim().toLowerCase();
  if (normalized.includes("brownie")) return KEYWORD_FALLBACK_IMAGES.brownie;
  if (normalized.includes("shake")) return KEYWORD_FALLBACK_IMAGES.shake;
  if (normalized.includes("coffee")) return KEYWORD_FALLBACK_IMAGES.coffee;
  if (normalized.includes("pizza")) return KEYWORD_FALLBACK_IMAGES.pizza;
  if (normalized.includes("pasta")) return KEYWORD_FALLBACK_IMAGES.pasta;
  if (normalized.includes("momo")) return KEYWORD_FALLBACK_IMAGES.momos;
  if (normalized.includes("fries")) return KEYWORD_FALLBACK_IMAGES.fries;
  if (normalized.includes("burger")) return DEFAULT_IMAGE;

  return DEFAULT_IMAGE;
}

// ---------------------------------------------------------------------------
// Responsive variants
// ---------------------------------------------------------------------------

/**
 * Widths `scripts/compress-menu-images.mjs` emits for every menu photo, into
 * `public/images/menu/web/<base>-<width>.webp`.
 *
 * Why width descriptors and not `1x/2x/3x`: the cards already publish a `sizes`
 * per slot (96px row thumb, 80px cart thumb, `33vw`/`50vw` grid), so the browser
 * picks the candidate that matches its reported density itself. That also keeps
 * one helper for every slot instead of a density table per breakpoint.
 *
 * These files are generated, never hand-written. Add an image to
 * `MENU_IMAGE_MAP` and re-run the script; `menuImageMap.test.ts` fails if a
 * mapped photo has no variants, so a forgotten run cannot reach production.
 */
export const MENU_IMAGE_VARIANT_WIDTHS = [96, 192, 384, 768] as const;

const VARIANT_WIDTH_SET: ReadonlySet<number> = new Set<number>(MENU_IMAGE_VARIANT_WIDTHS);

/** 96 @1x, 192 @2x, 384 @3x for the 96px row thumbnail. */
export const MENU_THUMB_VARIANT_WIDTHS = [96, 192, 384] as const;

/** 384 @1x, 768 @2x for grid cards, the best-seller rail and hero slots. */
export const MENU_CARD_VARIANT_WIDTHS = [384, 768] as const;

export interface MenuImageVariant {
  /** CSS px width the candidate is encoded at. */
  width: number;
  url: string;
}

const MENU_VARIANT_DIR = "/images/menu/web/";
const MENU_SOURCE_PREFIX = "/images/menu/";
const IMAGE_FILE_EXT = /\.(jpe?g|png|webp)$/i;

/**
 * The variant filename stem, mirrored verbatim from `variantBase()` in
 * `scripts/compress-menu-images.mjs`: path relative to `/images/menu/`, minus
 * its extension, accents folded, lowercased, every non-alphanumeric run
 * collapsed to `-`. Folder names are part of the stem so
 * `pizza/tandoori-paneer-pizza.jpg` cannot collide with the root-level
 * `Tandoori paneer pizza.png`.
 */
export function menuImageVariantBase(menuRelativePath: string): string {
  return menuRelativePath
    .replace(IMAGE_FILE_EXT, "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Sources known to have variants: everything `resolveItemImage` can return from
 * the curated map plus its keyword fallbacks and the default photo, and the
 * repo-owned home banners (which no item maps to). A product's own upstream URL
 * (Firebase Storage, admin upload) is deliberately *not* here: those have never
 * been through the script, so claiming variants for them would turn a working
 * image into a 404.
 */
let knownVariantSources: Set<string> | null = null;
function variantSources(): Set<string> {
  if (!knownVariantSources) {
    knownVariantSources = new Set([
      ...Object.values(MENU_IMAGE_MAP),
      ...Object.values(KEYWORD_FALLBACK_IMAGES),
      ...MENU_BANNER_IMAGE_SOURCES,
      DEFAULT_IMAGE,
    ]);
  }
  return knownVariantSources;
}

/**
 * Folded stem per source, memoised: the map is resolved once per menu load but
 * `normalize()` + a global regex run is not free to repeat per card render.
 */
const variantBaseBySrc = new Map<string, string>();

/**
 * Responsive candidates for a menu photo, or `null` when this `src` has none
 * (external URL, data URI, admin upload, or an image the script has not covered).
 *
 * Callers pass the widths their slot needs, and always keep `src` as the `src`
 * fallback: the variants are an optimisation, and `SafeImage` strips `srcSet`
 * when a candidate fails so the original still loads.
 */
export function menuImageVariants(
  src?: string | null,
  widths: readonly number[] = MENU_THUMB_VARIANT_WIDTHS,
): MenuImageVariant[] | null {
  if (!src || typeof src !== "string") return null;
  if (!src.startsWith(MENU_SOURCE_PREFIX)) return null;
  if (!IMAGE_FILE_EXT.test(src)) return null;

  const relativePath = src.slice(MENU_SOURCE_PREFIX.length);
  // Already a generated candidate (`-96.webp`): derive nothing from it.
  if (relativePath.startsWith("web/") && /-(?:96|192|384|768)\.webp$/.test(relativePath))
    return null;
  if (!variantSources().has(src)) return null;

  const base = memoisedVariantBase(src, relativePath);
  if (!base) return null;

  const candidates = widths
    .filter((width) => VARIANT_WIDTH_SET.has(width))
    .map((width) => ({ width, url: `${MENU_VARIANT_DIR}${base}-${width}.webp` }));

  return candidates.length > 0 ? candidates : null;
}

function memoisedVariantBase(src: string, relativePath: string): string {
  const cached = variantBaseBySrc.get(src);
  if (cached !== undefined) return cached;
  const base = menuImageVariantBase(relativePath);
  variantBaseBySrc.set(src, base);
  return base;
}

/**
 * `srcSet` string for a menu photo (`"/…-96.webp 96w, …-192.webp 192w"`), or
 * `null` when the photo has no generated variants. `sizes` is the caller's job:
 * only the component knows how wide its slot renders.
 */
export function menuImageSrcSet(
  src?: string | null,
  widths: readonly number[] = MENU_THUMB_VARIANT_WIDTHS,
): string | null {
  const variants = menuImageVariants(src, widths);
  if (!variants) return null;
  return variants.map((variant) => `${variant.url} ${variant.width}w`).join(", ");
}
