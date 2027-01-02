import { fail, ok, type ApiFailure, type ApiResult } from "@/core/network/http";
import { db } from "@/core/config/firebase";
import {
  collection,
  getDocs,
  doc,
  getDoc,
  query,
  where,
  limit,
  onSnapshot,
  type Unsubscribe,
} from "firebase/firestore";
import type {
  CustomizationGroup,
  CustomizationOption,
  MenuCategoryModel,
  Product,
  ProductDetails,
  ProductPage,
  SearchSuggestion,
} from "@/features/menu/models";
import { resolveItemImage } from "./menuImageMap";
import {
  outletConfigService,
  STORE_NOT_LINKED_CODE,
} from "@/features/stores/services/outletConfigService";

export type MenuCategory = MenuCategoryModel & { itemCount: number };
export type MenuItem = Product;

/**
 * Canonical menu source: the `products` collection (written by server
 * Petpooja sync). Partner filters by `branchId`, Delivery scopes by the
 * outlet's POS id, resolved through `GET /stores/:storeId/menu-scope`
 * (see `outletConfigService`). `petpoojaItemId` is the join key for 86-ing.
 * Legacy `petpooja_products` / `petpooja_categories` collections are
 * deprecated and intentionally not read here.
 */

// Helper to paginate a local array
function paginate<T>(items: T[], page: number, pageSize: number) {
  const start = (page - 1) * pageSize;
  return items.slice(start, start + pageSize);
}

function fuzzyMatch(text: string, query: string): boolean {
  const t = text.toLowerCase();
  const q = query.toLowerCase();
  if (t.includes(q)) return true;

  const words = q.split(/\s+/).filter(Boolean);
  if (words.length === 0) return false;

  return words.every((qw) => t.includes(qw));
}

/**
 * Search scope tabs. The `products` payload carries no `kind` field, so each
 * tab is answered from data the docs really have:
 * - `product` / `all` — plain text match (`all` additionally keeps combo
 *   bundles in the result set);
 * - `combo` — items in the POS combo category (`Combos` / `cat_combos`);
 * - `offer` — items carrying a real discount signal;
 * - `category` — items whose category matches the query.
 */
export type MenuSearchKind = "all" | "product" | "combo" | "category" | "offer";

export interface MenuSearchOptions {
  page?: number;
  pageSize?: number;
  kind?: MenuSearchKind;
}

/** One real-time, store-scoped menu snapshot plus explicit removals. */
export interface MenuStoreSnapshot {
  products: Product[];
  /** Ids Firestore reported as removed/changed out of the query — never inferred. */
  removedIds: string[];
  /**
   * True only for the whole-scoped query below (no page window, no limit)
   * backed by the server (`metadata.fromCache !== true`).
   * Page-shaped/partial/cache-only payloads must leave this false so consumers keep
   * loaded items and their remaining pagination instead of reconciling to a
   * subset.
   */
  complete: boolean;
}

function categoryHaystack(p: Product): string {
  return `${p.categoryName ?? ""} ${p.categoryId ?? ""}`;
}

function isComboItem(p: Product): boolean {
  return /combo/i.test(categoryHaystack(p));
}

function isOfferItem(p: Product): boolean {
  if (typeof p.discountPercentage === "number" && p.discountPercentage > 0) return true;
  if (typeof p.compareAtPrice === "number" && p.compareAtPrice > p.price) return true;
  const signal = [...(p.tags ?? []), ...(p.badges ?? []).map((b) => b.label)].join(" ");
  return /(offer|deal|bogo|discount)/i.test(signal);
}

/**
 * Modifier delta parser. Returns `null` for anything that is not a finite,
 * non-negative decimal (missing, unparseable, NaN/Infinity, negative).
 * `parseFloat(x) || 0` used to turn all of those into a ₹0 free add-on;
 * callers mark a `null` delta unavailable instead.
 */
function toModifierPriceDelta(value: unknown): number | null {
  const n =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^-?\d+(?:\.\d+)?$/.test(value.trim())
        ? Number(value.trim())
        : Number.NaN;
  return Number.isFinite(n) && n >= 0 ? (n === 0 ? 0 : n) : null;
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mapToCustomizationGroups(raw: any): CustomizationGroup[] {
  if (!Array.isArray(raw)) return [];
  // A malformed group/option must never throw here: this runs inside
  // snap.forEach for the whole store menu, so one bad doc would reject
  // every product. Skip malformed entries and keep the valid ones.
  return raw.flatMap((group) => {
    if (!isRecord(group)) return [];
    const min = Number(group.minSelections ?? group.minSelect ?? 0) || 0;
    // An absent/zero max is "uncapped" on the server, not "single-select". A
    // group that requires 2 selections must not collapse to a radio group the
    // customer can never satisfy.
    const rawMax = Number(group.maxSelections ?? group.maxSelect ?? 0) || 0;
    const max = rawMax > 0 ? rawMax : Math.max(min, 1);
    const selection = max > 1 ? ("multi" as const) : ("single" as const);
    const required = min > 0 || group.required === true;
    const rawOptions = Array.isArray(group.options) ? group.options : [];
    const groupUnavailable =
      group.isAvailable === false ||
      group.inStock === false ||
      group.available === false ||
      group.disabled === true;
    const options: CustomizationOption[] = rawOptions.flatMap((opt: any) => {
      if (!isRecord(opt)) return [];
      const rawPrice = "price" in opt ? opt.price : opt.priceDelta;
      const priceDelta = toModifierPriceDelta(rawPrice);
      const rawId = opt.id != null ? String(opt.id).trim() : "";
      const optionId = typeof opt.optionId === "string" ? opt.optionId.trim() : "";
      return [
        {
          id: rawId || optionId,
          name: opt.name || "",
          // Fail closed: an unparseable/negative delta is unavailable, never a free add-on.
          priceDelta: priceDelta ?? 0,
          isDefault: Boolean(opt.isDefault),
          outOfStock:
            groupUnavailable ||
            priceDelta === null ||
            opt.isAvailable === false ||
            opt.outOfStock === true ||
            opt.inStock === false ||
            opt.available === false ||
            opt.disabled === true,
        },
      ];
    });
    return [
      {
        id: group.id?.toString() || group.addon_group_id || "",
        name: group.name || group.addon_group_name || "Options",
        selection,
        required,
        minSelect: min,
        maxSelect: max,
        options,
      },
    ];
  });
}

/**
 * P1-12: prep time is a fact from the POS doc or nothing at all. A doc that
 * omits the field (or carries a non-positive/garbage value) yields `undefined`
 * so the card/meta renderer can hide the badge instead of an invented "15m".
 */
function toPrepMinutes(value: unknown): number | undefined {
  const n = typeof value === "string" ? Number(value.trim()) : value;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : undefined;
}

/**
 * Price normaliser for the `products` collection. Returns `null` for anything
 * that is not a finite amount above zero: a priceless doc used to be mapped to
 * `price: 0`, which rendered a sellable "Free" item and let the cart carry a
 * zero-priced line into checkout. The doc is excluded instead — a menu entry
 * with no price is a sync fault, not an offer.
 */
function toProductPrice(value: unknown): number | null {
  const n =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim().length > 0
        ? Number(value.trim())
        : Number.NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** First non-empty string among the naming aliases the POS writes. */
function firstNonEmptyString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return null;
}

/**
 * Map one raw product doc into the client shape.
 *
 * FAILS CLOSED: a doc with no usable name or no finite price above zero is not
 * a sellable product and returns `null`. Callers filter those out of lists and
 * answer `null` for single-item reads, so the menu never advertises an item
 * the money-time gate would refuse (or one priced at ₹0).
 */
export function mapProductDoc(data: any, docId: string): Product | null {
  const productName = firstNonEmptyString(data?.name, data?.itemname);
  const price = toProductPrice(data?.price);
  if (productName === null || price === null) return null;

  // Only known tokens map to a diet claim. "jain", "egg", "vegan" and any
  // unknown value stay undefined — cards render no mark rather than guessing
  // non-veg from a marker we do not understand.
  const explicitVeg =
    typeof data.isVeg === "boolean"
      ? data.isVeg
      : typeof data.veg === "boolean"
        ? data.veg
        : undefined;
  const dietaryTag = typeof data.dietaryTag === "string" ? data.dietaryTag.toLowerCase() : "";
  const veg =
    explicitVeg !== undefined
      ? explicitVeg
      : dietaryTag === "veg" || data.item_attributeid === "1"
        ? true
        : dietaryTag === "nonveg" || dietaryTag === "non-veg" || data.item_attributeid === "0"
          ? false
          : undefined;

  const customizations = mapToCustomizationGroups(data.customizations || []);

  const rawImageUrl =
    data.imageUrl || data.image || data.image_url || data.itemimage_url || undefined;
  const imageUrl = resolveItemImage(productName, rawImageUrl);
  const fallbackImageUrl =
    firstNonEmptyString(data.fallbackImageUrl) ?? resolveItemImage(productName);

  const badges = Array.isArray(data.badges) ? [...data.badges] : [];
  if (
    data.isBestSeller === true ||
    data.isBestseller ||
    data.bestseller ||
    (Array.isArray(data.tags) && data.tags.includes("bestseller"))
  ) {
    if (!badges.some((b: any) => b.id === "bestseller")) {
      badges.push({ id: "bestseller", label: "Bestseller", tone: "warning" });
    }
  }
  if (
    data.isChefsSpecial ||
    data.chefsSpecial ||
    (Array.isArray(data.tags) && data.tags.includes("chef_special"))
  ) {
    if (!badges.some((b: any) => b.id === "chefs_special")) {
      badges.push({ id: "chefs_special", label: "Chef's Special", tone: "primary" });
    }
  }
  if (data.isNew || data.new || (Array.isArray(data.tags) && data.tags.includes("new"))) {
    if (!badges.some((b: any) => b.id === "new")) {
      badges.push({ id: "new", label: "New", tone: "success" });
    }
  }

  return {
    id: docId,
    categoryId: data.categoryId || "uncategorized",
    categoryName: data.categoryName || data.categoryname || undefined,
    name: productName,
    description: data.description || data.itemdescription || "",
    price,
    compareAtPrice: data.compareAtPrice,
    discountPercentage: data.discountPercentage,
    veg,
    imageUrl,
    imageUrls: data.imageUrls || (imageUrl ? [imageUrl] : []),
    fallbackImageUrl,
    inStock:
      // C5 (session 20261129): the strict money-time gate sells ONLY an
      // explicit `inStock === true` AND refuses any sibling `false`
      // (`isAvailable`, `available`, `priceAvailable`). Showing a doc as
      // orderable when the server will refuse it meant a refusal at Pay
      // instead of an honest "unavailable" on the menu.
      data.inStock === true &&
      data.isAvailable !== false &&
      data.available !== false &&
      data.priceAvailable !== false &&
      // POS tombstone flags win over a stale `inStock: true` left by menuSyncWebhook
      // (canonical parity: soldOutTimer.scheduler isPosDelisted).
      data.delistedFromPos !== true &&
      data.ghostRetired !== true &&
      data.deleted !== true,
    customizable: customizations.length > 0 || Boolean(data.customizable),
    customizations,
    prepTimeMinutes: toPrepMinutes(data.prepTimeMinutes),
    badges,
    tags: data.tags || [],
    unavailableReason: data.unavailableReason,
  };
}

/**
 * Pure-veg catalogue boundary (owner constraint: the menu is 100% Pure Veg).
 *
 * `mapProductDoc` truthfully preserves an unknown or explicit non-veg marker;
 * the CUSTOMER CATALOGUE is contractually pure veg, so it clamps every product
 * to `veg: true` and logs an explicit non-veg doc as an import anomaly. The
 * presentation components stay truthful: they still render whatever model they
 * are given (see dietary-labels.polish.test.ts).
 */
export function toCatalogueProduct(product: Product): Product {
  if (product.veg === true) return product;
  if (product.veg === false) console.warn("menuService.nonveg_catalogue", product.id);
  return { ...product, veg: true };
}

/** Map a raw product doc into the detail shape the customizer needs. */
function toProductDetails(data: any, docId: string): ProductDetails | null {
  const baseProduct = mapProductDoc(data, docId);
  // Unnamed or priceless docs are not sellable products (see mapProductDoc).
  if (!baseProduct) return null;
  return {
    ...toCatalogueProduct(baseProduct),
    customizations: baseProduct.customizations ?? [],
    ingredients: data.ingredients || [],
    nutrition: data.nutrition || [],
    allowSpecialInstructions: data.allowSpecialInstructions ?? true,
  };
}

/**
 * Transitional fallback, used ONLY while the endpoint is unavailable or has
 * not answered yet: the POS id still present on some storefront documents.
 * This is the one remaining read of that document field — it is deleted with
 * the field itself, and the grep contract test pins it to this file. The
 * endpoint is always tried first; a positively-linked outlet never reaches
 * this reader.
 */
async function readLegacyStoreRestId(storeId: string): Promise<string | null> {
  try {
    const snap = await getDoc(doc(db, "stores", storeId));
    const exists = typeof snap.exists === "function" ? snap.exists() : true;
    if (!exists) return null;
    const raw = (snap.data() as Record<string, unknown> | undefined)?.petpoojaRestId;
    return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : null;
  } catch (e) {
    console.warn("menuService legacy store restId fallback failed:", e);
    return null;
  }
}

/**
 * The ONLY delivery-store → POS restID resolution for menu reads.
 *
 * It never falls back to the raw store id and never to an unscoped read: an
 * unlinked store, a missing store doc or a failed resolution all return an
 * honest `MENU_SCOPE_UNRESOLVED` failure, and callers fail closed instead of
 * reading another outlet's inventory. A `503`/transport failure says so with
 * retry copy; a `404 STORE_NOT_LINKED` says the menu isn't linked yet.
 * (Side note on the legacy branch below: a legacy value is returned
 * UNCACHED — the endpoint is the source of truth, so the next call must
 * retry it first rather than pinning a session-stale outlet.)
 */
type VerifiedMenuScope = { restId: string } | { restId: null; failure: ApiFailure };

const verifiedRestIdCache = new Map<string, string>();
async function resolveVerifiedMenuScope(storeId: string | undefined): Promise<VerifiedMenuScope> {
  if (!storeId) {
    return {
      restId: null,
      failure: fail("MENU_SCOPE_UNRESOLVED", "No menu is linked to this store yet."),
    };
  }
  const cached = verifiedRestIdCache.get(storeId);
  if (cached) return { restId: cached };

  const scope = await outletConfigService.getMenuScope(storeId);
  if (scope.success) {
    verifiedRestIdCache.set(storeId, scope.data.restId);
    return { restId: scope.data.restId };
  }

  const legacy = await readLegacyStoreRestId(storeId);
  if (legacy) {
    // Returned UNCACHED: never pin the transitional document fallback as a
    // session success — the endpoint is retried first on the next call.
    return { restId: legacy };
  }
  if (scope.error.code === STORE_NOT_LINKED_CODE) {
    return {
      restId: null,
      failure: fail(
        "MENU_SCOPE_UNRESOLVED",
        "This store's menu isn't linked yet. Please try again later if you think this is a mistake.",
        true,
        scope.error.details,
      ),
    };
  }
  return {
    restId: null,
    failure: fail(
      "MENU_SCOPE_UNRESOLVED",
      "Couldn't confirm this store's menu right now. Please try again.",
      true,
      scope.error.details,
    ),
  };
}

async function fetchStoreProducts(restId: string | undefined): Promise<Product[]> {
  // No restId (unlinked store, missing store doc) means NO scope — returning
  // the first 100 products of every outlet would show the wrong menu as if
  // it were this store's. Empty is honest; the UI shows its empty state.
  if (!restId) return [];
  const snap = await getDocs(query(collection(db, "products"), where("restId", "==", restId)));
  const all: Product[] = [];
  snap.forEach((d) => {
    // Priceless/unnamed rows are excluded, never rendered at ₹0.
    const product = mapProductDoc(d.data(), d.id);
    if (product) all.push(toCatalogueProduct(product));
  });
  return all;
}

/**
 * Session cache over the store's full product list. listCategories,
 * listProducts, search, popular/featured, and related all scanned the entire
 * `products` collection independently — one menu open cost 2 full scans plus
 * a repeat per search keystroke/session. Entries live 30s (POS syncs and the
 * live listener cover freshness; 86-ing never waits on this cache).
 */
const productsCache = new Map<string, { at: number; items: Product[] }>();
const PRODUCTS_CACHE_TTL_MS = 30_000;
/**
 * Invalidation epoch per key (+ a global epoch for clear-all). A cold fetch
 * captures its epoch before awaiting; if a live 86/price snapshot invalidates
 * mid-flight, the stale result must NOT repopulate the cache (it would revert
 * live availability for the remaining TTL). In-flight promises are deduped so
 * concurrent cold reads share one Firestore scan.
 */
const productsCacheGenerations = new Map<string, number>();
let productsCacheGlobalGeneration = 0;
const productsInFlight = new Map<string, Promise<Product[]>>();

function productsCacheEpoch(key: string): string {
  return `${productsCacheGlobalGeneration}:${productsCacheGenerations.get(key) ?? 0}`;
}

async function fetchStoreProductsCached(restId: string | undefined): Promise<Product[]> {
  // Defense in depth: no verified restId, no read (and nothing cached).
  if (!restId) return [];
  const key = restId;
  const hit = productsCache.get(key);
  if (hit && Date.now() - hit.at < PRODUCTS_CACHE_TTL_MS) return hit.items;
  const inFlight = productsInFlight.get(key);
  if (inFlight) return inFlight;
  const epochAtStart = productsCacheEpoch(key);
  // Ownership token: the in-flight entry is removed only when it is still the
  // settlement of THIS request, without referencing the promise before its
  // initializer finishes (TS2454) or needing a reassigned `let` (prefer-const).
  const entry: { promise?: Promise<Product[]> } = {};
  const promise = (async () => {
    try {
      // Raw fetch here — calling the cached wrapper would recurse forever.
      const items = await fetchStoreProducts(restId);
      if (productsCacheEpoch(key) === epochAtStart) {
        productsCache.set(key, { at: Date.now(), items });
      }
      return items;
    } finally {
      if (productsInFlight.get(key) === entry.promise) productsInFlight.delete(key);
    }
  })();
  entry.promise = promise;
  productsInFlight.set(key, promise);
  return promise;
}

/** Drop cached product lists (e.g. after a POS menu sync lands). */
export function invalidateMenuCache(restId?: string): void {
  if (restId) {
    productsCacheGenerations.set(restId, (productsCacheGenerations.get(restId) ?? 0) + 1);
    productsCache.delete(restId);
    productsInFlight.delete(restId);
    return;
  }
  productsCacheGlobalGeneration += 1;
  productsCache.clear();
  productsInFlight.clear();
}

function deriveCategories(all: Product[]): MenuCategory[] {
  const seen = new Map<string, MenuCategory>();
  for (const p of all) {
    const id = p.categoryId || "uncategorized";
    const existing = seen.get(id);
    if (existing) {
      existing.itemCount += 1;
    } else {
      seen.set(id, {
        id,
        name: p.categoryName || (id === "uncategorized" ? "Other" : id),
        order: seen.size + 1,
        itemCount: 1,
        imageUrl: p.imageUrl,
      });
    }
  }
  return [...seen.values()].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
}

/**
 * Store-bound read for the cart / reorder path.
 *
 * `storeId` is a promise about WHICH outlet's inventory may be returned:
 * - the store must resolve to a verified restID, or the read fails closed;
 * - a direct doc hit must be owned by that restID, else the answer is "not in
 *   this store" (ok(null)) rather than another outlet's copy;
 * - the legacy `petpoojaItemId` join is bounded to the same restID and must be
 *   unambiguous. A bare `limit(1)` used to hand back an arbitrary outlet's doc.
 */
async function loadProductScoped(
  id: string,
  storeId: string,
): Promise<ApiResult<ProductDetails | null>> {
  const scope = await resolveVerifiedMenuScope(storeId);
  if (scope.restId === null) {
    return fail(
      "PRODUCT_SCOPE_UNRESOLVED",
      scope.failure.error.message,
      scope.failure.error.retryable,
      scope.failure.error.details,
    );
  }
  const restId = scope.restId;

  const direct = await getDoc(doc(db, "products", id));
  if (direct.exists()) {
    const data = direct.data();
    const owner = typeof data.restId === "string" ? data.restId : undefined;
    // Ownership is a fact we either have or do not: an unowned/unverifiable doc
    // is not this store's product.
    return owner === restId ? ok(toProductDetails(data, direct.id)) : ok(null);
  }

  const matches = await getDocs(
    query(
      collection(db, "products"),
      where("petpoojaItemId", "==", id),
      where("restId", "==", restId),
      limit(2),
    ),
  );
  if (matches.empty) return ok(null);
  if (matches.docs.length > 1) {
    return fail(
      "PRODUCT_AMBIGUOUS",
      "More than one item matches this reference. Please pick it from the menu.",
    );
  }
  return ok(toProductDetails(matches.docs[0].data(), matches.docs[0].id));
}

export const menuService = {
  /** One full, verified outlet snapshot for Home's categories and food rails. */
  async listHomeCatalog(
    storeId: string,
  ): Promise<ApiResult<{ products: Product[]; categories: MenuCategory[] }>> {
    try {
      const scope = await resolveVerifiedMenuScope(storeId);
      if (scope.restId === null) {
        return scope.failure;
      }
      const products = await fetchStoreProductsCached(scope.restId);
      return ok({ products, categories: deriveCategories(products) });
    } catch {
      return fail("MENU_FETCH_FAILED", "Could not load this store's menu.");
    }
  },

  async listCategories(storeId?: string): Promise<ApiResult<MenuCategory[]>> {
    try {
      const scope = await resolveVerifiedMenuScope(storeId);
      if (scope.restId === null) return scope.failure;
      const all = await fetchStoreProductsCached(scope.restId);
      return ok(deriveCategories(all));
    } catch (e: any) {
      console.error("Failed to list categories", e);
      return fail("MENU_FETCH_FAILED", "Could not load menu categories.");
    }
  },

  async listProducts(
    storeId: string | undefined,
    categoryId: string | undefined,
    page = 1,
    pageSize = 100,
  ): Promise<ApiResult<ProductPage>> {
    // No store selected: honest empty page, and crucially NO query — an
    // unscoped read would return other outlets' items and prices.
    if (!storeId) return ok({ items: [], page, pageSize, total: 0 });
    try {
      const scope = await resolveVerifiedMenuScope(storeId);
      if (scope.restId === null) return scope.failure;
      let all = await fetchStoreProductsCached(scope.restId);
      if (categoryId) {
        all = all.filter((p) => p.categoryId === categoryId);
      }
      return ok({ items: paginate(all, page, pageSize), page, pageSize, total: all.length });
    } catch (e: any) {
      console.error("Failed to list products", e);
      return fail("MENU_FETCH_FAILED", "Could not load products.");
    }
  },

  async getProduct(id: string, storeId?: string): Promise<ApiResult<ProductDetails | null>> {
    // No selected store means no verified scope: fail closed rather than
    // returning whichever outlet's doc happens to carry this id/SKU.
    if (!storeId) {
      return fail("PRODUCT_SCOPE_UNRESOLVED", "No menu is linked to this store yet.");
    }
    try {
      return await loadProductScoped(id, storeId);
    } catch (e: any) {
      console.error("Failed to get product", e);
      return fail("MENU_FETCH_FAILED", "Could not load product details.");
    }
  },

  async listCustomizations(
    productId: string,
    storeId?: string,
  ): Promise<ApiResult<CustomizationGroup[]>> {
    try {
      const detail = await this.getProduct(productId, storeId);
      // A failed read is not "this item has no options": propagating it keeps
      // the customizer from offering a required group it never saw.
      if (!detail.success) {
        return fail(detail.error.code, detail.error.message, detail.error.retryable);
      }
      if (!detail.data) return ok([]);
      return ok(detail.data.customizations || []);
    } catch (e: any) {
      console.error("Failed to list customizations", e);
      return fail("MENU_FETCH_FAILED", "Could not load item options.");
    }
  },

  async listRelatedProducts(productId: string, storeId?: string): Promise<ApiResult<Product[]>> {
    try {
      const current = await this.getProduct(productId, storeId);
      // The caller already handles an empty rail, but a failed read must not be
      // dressed up as "no related items".
      if (!current.success) {
        return fail(current.error.code, current.error.message, current.error.retryable);
      }
      if (!current.data) return ok([]);
      const scope = await resolveVerifiedMenuScope(storeId);
      if (scope.restId === null) return scope.failure;
      const all = await fetchStoreProductsCached(scope.restId);
      return ok(
        all
          // Exclude by the RESOLVED doc id, not only the caller-supplied id:
          // a legacy petpoojaItemId resolves to a different doc id, and
          // comparing against the SKU alone put the item in its own rail.
          .filter(
            (p) =>
              p.id !== productId &&
              p.id !== current.data!.id &&
              p.categoryId === current.data!.categoryId,
          )
          .slice(0, 6),
      );
    } catch (e: any) {
      // The product page already falls back to an empty rail on a failure, so
      // report it honestly instead of dressing a failed read as "no related
      // items" (that hid an outage as a merchandising fact).
      console.error("Failed to list related products", e);
      return fail("MENU_FETCH_FAILED", "Could not load related items.");
    }
  },

  async listPopular(storeId?: string): Promise<ApiResult<Product[]>> {
    try {
      // Server products carry no popularity tags yet — serve in-stock only.
      // Never fall back to out-of-stock rows when none are in stock.
      const scope = await resolveVerifiedMenuScope(storeId);
      if (scope.restId === null) return scope.failure;
      const all = await fetchStoreProductsCached(scope.restId);
      return ok(all.filter((p) => p.inStock === true).slice(0, 8));
    } catch (e: any) {
      console.error("Failed to list popular products", e);
      return fail("MENU_FETCH_FAILED", "Could not load popular items.");
    }
  },

  async listFeatured(storeId?: string): Promise<ApiResult<Product[]>> {
    try {
      const scope = await resolveVerifiedMenuScope(storeId);
      if (scope.restId === null) return scope.failure;
      const all = await fetchStoreProductsCached(scope.restId);
      return ok(all.filter((p) => p.inStock === true).slice(0, 8));
    } catch (e: any) {
      console.error("Failed to list featured products", e);
      return fail("MENU_FETCH_FAILED", "Could not load featured items.");
    }
  },

  async search(
    storeId: string | undefined,
    searchQuery: string,
    opts: MenuSearchOptions = {},
  ): Promise<ApiResult<ProductPage>> {
    const page = opts.page ?? 1;
    const pageSize = opts.pageSize ?? 20;
    const kind: MenuSearchKind = opts.kind ?? "all";
    try {
      const term = searchQuery.trim().toLowerCase();
      if (!term) return ok({ items: [], page, pageSize, total: 0 });

      const scope = await resolveVerifiedMenuScope(storeId);
      if (scope.restId === null) return scope.failure;
      const all = await fetchStoreProductsCached(scope.restId);

      // `kind` is a real scope over the one payload we have: every doc carries
      // its category, so combos are the POS "Combos" category and offers are
      // the items carrying an actual discount. `all` keeps the original
      // name/description/tag matching untouched.
      let scoped = all;
      if (kind === "product") scoped = all.filter((p) => !isComboItem(p));
      else if (kind === "combo") scoped = all.filter(isComboItem);
      else if (kind === "offer") scoped = all.filter(isOfferItem);

      const hits =
        kind === "category"
          ? all.filter((p) => fuzzyMatch(categoryHaystack(p), term))
          : scoped.filter((p) => {
              const haystack = [
                p.name,
                p.description ?? "",
                // Scoped kinds also match their category name, so a "combo"
                // query reaches bundles whose names never say combo.
                ...(kind === "combo" || kind === "offer" ? [categoryHaystack(p)] : []),
                ...(p.tags ?? []),
              ].join(" ");
              return fuzzyMatch(haystack, term);
            });

      return ok({ items: paginate(hits, page, pageSize), page, pageSize, total: hits.length });
    } catch (e: any) {
      return fail("MENU_SEARCH_FAILED", "Search failed.");
    }
  },

  async suggest(
    storeId: string | undefined,
    searchQuery: string,
  ): Promise<ApiResult<SearchSuggestion[]>> {
    const page = await this.search(storeId, searchQuery, { page: 1, pageSize: 6 });
    if (!page.success) {
      return fail(page.error.code, page.error.message, page.error.retryable, page.error.details);
    }
    return ok(
      page.data.items.map((p) => ({
        id: `sug_${p.id}`,
        label: p.name,
        kind: "product",
        targetId: p.id,
      })),
    );
  },

  /**
   * "Trending" seeds the search screen's chips — so they must be real product
   * names from the store's `products` collection (a fabricated chip that
   * matches nothing is a dead tap). Ranked bestseller-first, in-stock only;
   * empty when the menu can't be read, so the section simply hides.
   */
  async listTrending(storeId?: string): Promise<ApiResult<SearchSuggestion[]>> {
    try {
      const scope = await resolveVerifiedMenuScope(storeId);
      if (scope.restId === null) return scope.failure;
      const products = await fetchStoreProductsCached(scope.restId);
      const candidates = products.filter((p) => p.inStock === true);
      if (candidates.length === 0) return ok([]);

      const rank = (p: Product): number => {
        const signals = [...(p.badges ?? []).map((b) => b.label), ...(p.tags ?? [])]
          .join(" ")
          .toLowerCase();
        if (signals.includes("bestseller") || signals.includes("best seller")) return 0;
        if (signals.includes("chef") || signals.includes("special")) return 1;
        if (signals.includes("new")) return 2;
        return 3;
      };

      const ranked = candidates
        .map((product, index) => ({ product, index }))
        .sort((a, b) => rank(a.product) - rank(b.product) || a.index - b.index)
        .slice(0, 6);

      return ok(
        ranked.map(({ product }) => ({
          id: `tr_${product.id}`,
          label: product.name,
          kind: "product" as const,
          targetId: product.id,
        })),
      );
    } catch (e: any) {
      // Decorative chips, but an outage is still an outage: the search screen
      // hides the section on failure instead of showing invented/empty results.
      console.error("Failed to list trending items", e);
      return fail("MENU_FETCH_FAILED", "Could not load trending items.");
    }
  },

  async listItems(categoryId?: string, storeId?: string): Promise<ApiResult<MenuItem[]>> {
    const page = await this.listProducts(storeId, categoryId);
    return page.success ? ok(page.data.items) : page;
  },

  async getItem(id: string, storeId?: string): Promise<ApiResult<MenuItem | null>> {
    const detail = await this.getProduct(id, storeId);
    return detail.success ? ok(detail.data as MenuItem | null) : detail;
  },

  /**
   * Real-time listener for the canonical `products` collection.
   * Categories derive from the items (single source of truth).
   */
  subscribeCategories(
    storeId: string | undefined,
    callback: (result: ApiResult<MenuCategory[]>) => void,
  ): () => void {
    let innerUnsub: Unsubscribe | null = null;
    let cancelled = false;
    void (async () => {
      try {
        const scope = await resolveVerifiedMenuScope(storeId);
        if (cancelled) return;
        if (scope.restId === null) {
          callback(scope.failure);
          return;
        }
        const restId = scope.restId;
        const q = query(collection(db, "products"), where("restId", "==", restId));
        innerUnsub = onSnapshot(
          q,
          (snap) => {
            if (cancelled) return;
            const all: Product[] = [];
            snap.forEach((d) => {
              const product = mapProductDoc(d.data(), d.id);
              if (product) all.push(toCatalogueProduct(product));
            });
            callback(ok(deriveCategories(all)));
          },
          (err) => {
            if (cancelled) return;
            console.warn("menuService.subscribeCategories snapshot error:", err);
            callback(fail("MENU_SYNC_FAILED", "Failed to sync categories in real-time."));
          },
        );
        if (cancelled) {
          innerUnsub();
          innerUnsub = null;
        }
      } catch (err) {
        if (cancelled) return;
        console.warn("menuService.subscribeCategories setup error:", err);
        callback(fail("MENU_SYNC_FAILED", "Failed to sync categories in real-time."));
      }
    })();

    return () => {
      cancelled = true;
      if (innerUnsub) {
        innerUnsub();
        innerUnsub = null;
      }
    };
  },

  /**
   * Real-time listener for canonical products & 86ing (<5s sync).
   */
  subscribeProducts(
    storeId: string | undefined,
    categoryId: string | undefined,
    callback: (result: ApiResult<ProductPage>) => void,
    page = 1,
    pageSize = 40,
  ): () => void {
    let innerUnsub: Unsubscribe | null = null;
    let cancelled = false;
    void (async () => {
      try {
        const scope = await resolveVerifiedMenuScope(storeId);
        if (cancelled) return;
        // Same scope rule as the category listener: no verified restId, no stream.
        if (scope.restId === null) {
          callback(scope.failure);
          return;
        }
        const restId = scope.restId;
        const q = query(collection(db, "products"), where("restId", "==", restId));
        innerUnsub = onSnapshot(
          q,
          (snap) => {
            if (cancelled) return;
            let all: Product[] = [];
            snap.forEach((d) => {
              const product = mapProductDoc(d.data(), d.id);
              if (product) all.push(toCatalogueProduct(product));
            });
            if (categoryId) all = all.filter((p) => p.categoryId === categoryId);
            callback(
              ok({ items: paginate(all, page, pageSize), page, pageSize, total: all.length }),
            );
          },
          (err) => {
            if (cancelled) return;
            console.warn("menuService.subscribeProducts snapshot error:", err);
            callback(fail("MENU_SYNC_FAILED", "Failed to sync products in real-time."));
          },
        );
        if (cancelled) {
          innerUnsub();
          innerUnsub = null;
        }
      } catch (err) {
        if (cancelled) return;
        console.warn("menuService.subscribeProducts setup error:", err);
        callback(fail("MENU_SYNC_FAILED", "Failed to sync products in real-time."));
      }
    })();

    return () => {
      cancelled = true;
      if (innerUnsub) {
        innerUnsub();
        innerUnsub = null;
      }
    };
  },

  /**
   * Real-time, store-scoped menu snapshot for the continuous menu page.
   *
   * Unlike `subscribeProducts` (page-shaped and optionally category-filtered)
   * this delivers the whole scoped query plus the ids Firestore explicitly
   * reported as removed. The menu store needs both: one to update cards that
   * were loaded long ago, the other to only ever delete on real evidence.
   */
  subscribeStoreProducts(
    storeId: string | undefined,
    callback: (result: ApiResult<MenuStoreSnapshot>) => void,
  ): () => void {
    let innerUnsub: Unsubscribe | null = null;
    let cancelled = false;
    void (async () => {
      try {
        const scope = await resolveVerifiedMenuScope(storeId);
        if (cancelled) return;
        if (scope.restId === null) {
          callback(scope.failure);
          return;
        }
        const restId = scope.restId;
        innerUnsub = onSnapshot(
          query(collection(db, "products"), where("restId", "==", restId)),
          (snap) => {
            if (cancelled) return;
            const products: Product[] = [];
            snap.forEach((d) => {
              const product = mapProductDoc(d.data(), d.id);
              if (product) products.push(toCatalogueProduct(product));
            });
            const removedIds = snap
              .docChanges()
              .filter((change) => change.type === "removed")
              .map((change) => change.doc.id);
            // The query is `where(restId == …)` with no limit and no page
            // window, so membership in this payload is the store's whole
            // catalog. That is the ONE place allowed to claim completeness —
            // except a cache-only snapshot, which may be a stale local subset:
            // claiming completeness there would prune already-loaded items.
            callback(ok({ products, removedIds, complete: snap.metadata?.fromCache !== true }));
          },
          (err) => {
            if (cancelled) return;
            console.warn("menuService.subscribeStoreProducts snapshot error:", err);
            callback(fail("MENU_SYNC_FAILED", "Failed to sync the menu in real-time."));
          },
        );
        if (cancelled) {
          innerUnsub();
          innerUnsub = null;
        }
      } catch (err) {
        if (cancelled) return;
        console.warn("menuService.subscribeStoreProducts setup error:", err);
        callback(fail("MENU_SYNC_FAILED", "Failed to sync the menu in real-time."));
      }
    })();

    return () => {
      cancelled = true;
      if (innerUnsub) {
        innerUnsub();
        innerUnsub = null;
      }
    };
  },

  /**
   * Real-time single product listener (e.g. For product details modal).
   */
  subscribeProduct(
    id: string,
    callback: (result: ApiResult<ProductDetails | null>) => void,
    storeId?: string,
  ): () => void {
    let innerUnsub: Unsubscribe | null = null;
    let cancelled = false;
    void (async () => {
      try {
        const scope = await resolveVerifiedMenuScope(storeId);
        if (cancelled) return;
        if (scope.restId === null) {
          callback(scope.failure);
          return;
        }
        const restId = scope.restId;
        innerUnsub = onSnapshot(
          doc(db, "products", id),
          (snap) => {
            if (cancelled) return;
            if (!snap.exists()) {
              callback(ok(null));
              return;
            }
            const data = snap.data();
            // Another outlet's doc (or an unowned one) is not this store's
            // product — never stream its price/details as if it were.
            callback(ok(data.restId === restId ? toProductDetails(data, snap.id) : null));
          },
          (err) => {
            if (cancelled) return;
            console.warn("menuService.subscribeProduct snapshot error:", err);
            callback(fail("PRODUCT_SYNC_FAILED", "Could not sync product details."));
          },
        );
        if (cancelled) {
          innerUnsub();
          innerUnsub = null;
        }
      } catch (err) {
        if (cancelled) return;
        console.warn("menuService.subscribeProduct setup error:", err);
        callback(fail("PRODUCT_SYNC_FAILED", "Could not sync product details."));
      }
    })();

    return () => {
      cancelled = true;
      if (innerUnsub) {
        innerUnsub();
        innerUnsub = null;
      }
    };
  },
};
