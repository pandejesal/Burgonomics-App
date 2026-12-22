import { create } from "zustand";
import { persist, createJSONStorage } from "zustand/middleware";
import type { AppliedPromo, CartLine, CartModifier, CartStatus } from "@/features/cart/models";
import type { Product } from "@/features/menu/models";
import { currentScopedUid, onAuthUidChange } from "@/features/auth/utils/scopedPersistence";
import { round2 } from "@/core/utils/format";

export const PRICE_LOCK_DURATION_MS = 10 * 60 * 1000; // 10 minutes

/**
 * Optional scope for `revalidateWithProducts`. When supplied, ONLY lines
 * matching a listed line id or product id are revalidated; every other line
 * is returned untouched. This is what reorder uses: it verifies its own
 * freshly-read products, and a partial product set must never mark the
 * customer's unrelated existing lines unavailable. Omitting the scope keeps
 * the full-catalogue semantics (any line missing from `products` fails
 * closed as unavailable).
 */
export interface RevalidateScope {
  lineIds?: Iterable<string>;
  productIds?: Iterable<string>;
}

interface CartState {
  // Persisted
  storeId: string | null;
  lines: CartLine[];
  promo: AppliedPromo | null;
  priceLockExpiresAt: number | null;
  /**
   * Uid that authored the persisted lines: `null` = guest-authored,
   * `undefined` = not yet known (no lines authored this session, or a legacy
   * payload that predates this field). Stamped into the `burg.cart` payload
   * so rehydrate can fail closed when the authoring account is not the
   * account now signed in — the live uid listener only sees transitions,
   * so a cart left by a dead restored session would otherwise sail through
   * the cold-start trust below into the next person's cart.
   */
  authoringUid: string | null | undefined;

  // Runtime
  status: CartStatus;
  error: string | null;
  /**
   * Monotonic basket-change counter (not persisted). Bumped by every
   * pricing-relevant mutation (add/remove/quantity/clear/reset) so an
   * in-flight promo quote can detect that the basket it priced no longer
   * exists and must not resurrect its promo.
   */
  basketEpoch: number;
  /** Future sync placeholder — flips to true when a mutation happens offline. */
  syncPending: boolean;

  // Mutations
  addLine: (line: CartLine) => void;
  removeLine: (lineId: string) => void;
  updateQuantity: (lineId: string, quantity: number) => void;
  updateNotes: (lineId: string, notes: string) => void;
  clear: () => void;

  setPromo: (promo: AppliedPromo | null) => void;
  setStatus: (status: CartStatus) => void;
  setError: (message: string | null) => void;
  setSyncPending: (v: boolean) => void;
  renewPriceLock: () => void;
  isPriceLockExpired: () => boolean;
  revalidateWithProducts: (
    products: Product[],
    scope?: RevalidateScope,
  ) => { changed: boolean; messages: string[] };
  /** Replace all lines. Used when a store switch confirms a wipe. */
  reset: (storeId?: string | null) => void;
}

const initialStatus = (lines: CartLine[]): CartStatus => (lines.length ? "ready" : "empty");

const AUTHORING_UID_KEYS = ["authoringUid", "ownerUid", "authorUid", "uid"] as const;

/**
 * Reads the authoring uid from a persisted payload. Returns `undefined` for
 * an absent or malformed field (legacy payload, tampered copy) and `null`
 * only for an explicitly guest-authored (`null`) cart — the distinction the
 * rehydrate gate relies on. Older alias keys are accepted on read; writes
 * always emit `authoringUid`.
 */
function readPersistedAuthoringUid(record: Record<string, unknown>): string | null | undefined {
  for (const key of AUTHORING_UID_KEYS) {
    if (!(key in record)) continue;
    const value = record[key];
    if (value === null) return null;
    return typeof value === "string" && value.length > 0 ? value : undefined;
  }
  return undefined;
}

/**
 * Rehydrate gate: drop the persisted cart when it has no trustworthy author
 * (legacy/malformed — fail closed), or when a signed author differs from the
 * current uid (including a dead session restored as guest/`null`). A
 * guest-authored (`null`) cart carries over to whoever signs in next, which
 * is the documented guest-cart-preservation behaviour.
 */
export function shouldClearRehydratedCart(
  authoringUid: string | null | undefined,
  currentUid: string | null,
): boolean {
  if (authoringUid === undefined) return true;
  return authoringUid !== null && authoringUid !== currentUid;
}

export const useCartStore = create<CartState>()(
  persist(
    (set, get) => ({
      storeId: null,
      lines: [],
      promo: null,
      priceLockExpiresAt: null,
      authoringUid: undefined,

      status: "empty",
      error: null,
      basketEpoch: 0,
      syncPending: false,

      addLine: (line) =>
        set((s) => {
          if (s.storeId && s.storeId !== line.storeId) {
            return { error: "Cart belongs to a different store." };
          }
          // Clamp every entry path 1..99: the product page used to push
          // 9999× lines straight past the merge clamp below.
          const clean: CartLine = {
            ...line,
            quantity: Math.min(99, Math.max(1, Math.floor(line.quantity) || 1)),
          };
          const key = signatureOf(clean);
          const existingIdx = s.lines.findIndex((l) => signatureOf(l) === key);
          let lines: CartLine[];
          if (existingIdx >= 0) {
            lines = s.lines.map((l, i) =>
              i === existingIdx ? { ...l, quantity: Math.min(99, l.quantity + clean.quantity) } : l,
            );
          } else {
            lines = [...s.lines, clean];
          }
          return {
            lines,
            storeId: line.storeId,
            // Stamp the author on first authorship; an existing signed author
            // is never restamped onto a different uid mid-cart.
            authoringUid: s.authoringUid ?? currentScopedUid(),
            basketEpoch: s.basketEpoch + 1,
            // A merge keeps the EXISTING line's unit price (the incoming one
            // is discarded), and nothing revalidated that price — extending
            // the lock here would lock in a stale price for another 10
            // minutes. Only a genuinely new line earns a fresh lock; a merge
            // into an expired/unset lock stays expired so checkout re-prices.
            priceLockExpiresAt:
              existingIdx >= 0 ? s.priceLockExpiresAt : Date.now() + PRICE_LOCK_DURATION_MS,
            status: "ready",
            error: null,
          };
        }),

      removeLine: (lineId) =>
        set((s) => {
          const lines = s.lines.filter((l) => l.lineId !== lineId);
          return {
            lines,
            // An emptied cart carries no author into the next account.
            authoringUid: lines.length
              ? (s.authoringUid ?? currentScopedUid())
              : currentScopedUid(),
            basketEpoch: s.basketEpoch + 1,
            status: initialStatus(lines),
            storeId: lines.length ? s.storeId : null,
            promo: lines.length ? s.promo : null,
            priceLockExpiresAt: lines.length ? s.priceLockExpiresAt : null,
          };
        }),

      updateQuantity: (lineId, quantity) => {
        if (typeof quantity !== "number" || !Number.isFinite(quantity) || quantity <= 0) {
          get().removeLine(lineId);
          return;
        }
        const validQuantity = Math.min(99, Math.max(1, Math.floor(quantity)));
        set((s) => ({
          basketEpoch: s.basketEpoch + 1,
          // Stamp authorship like add/remove do: a cart seeded via setState
          // (author still undefined) must not keep an unknown author in
          // memory while the persisted payload claims the current uid.
          authoringUid: s.authoringUid ?? currentScopedUid(),
          lines: s.lines.map((l) => (l.lineId === lineId ? { ...l, quantity: validQuantity } : l)),
        }));
      },

      updateNotes: (lineId, notes) =>
        set((s) => ({
          // Same authorship stamp as every other mutation (see updateQuantity).
          authoringUid: s.authoringUid ?? currentScopedUid(),
          lines: s.lines.map((l) =>
            l.lineId === lineId ? { ...l, notes: notes || undefined } : l,
          ),
        })),

      clear: () =>
        set((s) => ({
          lines: [],
          storeId: null,
          promo: null,
          authoringUid: currentScopedUid(),
          basketEpoch: s.basketEpoch + 1,
          priceLockExpiresAt: null,
          status: "empty",
          error: null,
        })),

      setPromo: (promo) => set({ promo }),
      setStatus: (status) => set({ status }),
      setError: (message) => set({ error: message }),
      setSyncPending: (v) => set({ syncPending: v }),

      // An empty cart has no prices to lock: never mint a lock for one, or
      // the first line added later could inherit a lock stamped before its
      // price existed (addLine overwrites it for new lines, but a merged or
      // setState-seeded line would otherwise trust the stale timestamp).
      renewPriceLock: () =>
        set((s) =>
          s.lines.length ? { priceLockExpiresAt: Date.now() + PRICE_LOCK_DURATION_MS } : {},
        ),

      isPriceLockExpired: () => {
        const { priceLockExpiresAt: expires, lines } = get();
        // Only an empty cart is fresh without a lock. A non-empty cart with
        // no lock (e.g. rehydrated from storage) is expired, so validateCart
        // refreshes it against the live menu instead of trusting stale prices.
        if (lines.length === 0) return false;
        if (!expires) return true;
        return Date.now() > expires;
      },

      revalidateWithProducts: (products: Product[], scope?: RevalidateScope) => {
        const s = get();
        const productMap = new Map(products.map((p) => [p.id, p]));
        const scopeLineIds = scope?.lineIds ? new Set(scope.lineIds) : undefined;
        const scopeProductIds = scope?.productIds ? new Set(scope.productIds) : undefined;
        // The lock is ONE timestamp for the whole cart, so it may only be
        // renewed when this read verified EVERY line. A scoped read (reorder)
        // that leaves other lines untouched must not extend their lock —
        // doing so masked an expired lock on unverified lines and let
        // validateCart skip the full re-check those lines still owed.
        const coversAllLines =
          scope === undefined ||
          s.lines.every(
            (line) => scopeLineIds?.has(line.lineId) || scopeProductIds?.has(line.productId),
          );
        const messages: string[] = [];
        let changed = false;

        const updatedLines = s.lines.map((line) => {
          // Scoped revalidation (reorder): lines outside the scope were never
          // part of this read, so absence from `products` proves nothing
          // about them — leave them exactly as they are.
          if (
            scope !== undefined &&
            !scopeLineIds?.has(line.lineId) &&
            !scopeProductIds?.has(line.productId)
          ) {
            return line;
          }
          const prod = productMap.get(line.productId);
          if (!prod) {
            // Fail-closed: a cart line whose product cannot be verified against
            // this store's live menu (deleted doc, cross-store stray, menu
            // window) must not keep claiming availability — previously the
            // unmatched line silently passed as available.
            changed = true;
            messages.push(`${line.name} is no longer available — please review your cart.`);
            return {
              ...line,
              availability: "unavailable" as const,
              unavailableReason: "Could not verify this item in the live menu.",
            };
          }

          // A present-but-corrupt modifier delta (null from a broken doc,
          // NaN, a string) is unverifiable money: fail closed instead of
          // coercing it to 0 and repricing the line at its base. An absent
          // (`undefined`) delta still means "no surcharge", matching
          // reorderValidation.readMoney.
          const hasInvalidDelta = (line.modifiers ?? []).some((m) => {
            const raw: unknown = (m as { priceDelta?: unknown }).priceDelta;
            return raw !== undefined && (typeof raw !== "number" || !Number.isFinite(raw));
          });
          if (hasInvalidDelta) {
            changed = true;
            messages.push(
              `${line.name} has a price we can't verify right now — please review your cart.`,
            );
            return {
              ...line,
              availability: "unavailable" as const,
              unavailableReason: "Could not verify this item's price in the live menu.",
            };
          }

          let lineChanged = false;
          let newPrice = line.unitPrice;
          let newAvailability = line.availability;

          // `unitPrice` is all-in (base + modifiers), while `prod.price` is the
          // base menu price. Compare like-for-like on the base so customized
          // lines don't get a bogus "price updated" message — and so the add-on
          // deltas survive a menu price change instead of being stripped.
          const modifierDelta = (line.modifiers ?? []).reduce(
            (sum, m) =>
              sum +
              (typeof (m as { priceDelta?: unknown }).priceDelta === "number"
                ? (m.priceDelta as number)
                : 0),
            0,
          );
          const lineBasePrice = round2(line.unitPrice - modifierDelta);

          if (prod.price !== lineBasePrice) {
            messages.push(
              `Price for ${line.name} updated from ₹${lineBasePrice} to ₹${prod.price}.`,
            );
            newPrice = round2(prod.price + modifierDelta);
            lineChanged = true;
          }

          if (!prod.inStock && line.availability !== "unavailable") {
            messages.push(`${line.name} is now out of stock.`);
            newAvailability = "unavailable";
            lineChanged = true;
          } else if (prod.inStock && line.availability === "unavailable") {
            // RECOVERY: a restocked item must unlock the line. The 86ing
            // branch above never flipped availability back, so a customer's
            // cart stayed permanently locked out after the kitchen restocked
            // the item (checkout refused the line until manual re-add).
            messages.push(`${line.name} is back in stock.`);
            newAvailability = "available";
            lineChanged = true;
          }

          if (lineChanged) {
            changed = true;
            const updated: CartLine = {
              ...line,
              unitPrice: newPrice,
              price: newPrice,
              availability: newAvailability as CartLine["availability"],
            };
            // A recovered line keeps its reason string otherwise.
            if (newAvailability === "available" && updated.unavailableReason !== undefined) {
              delete updated.unavailableReason;
            }
            return updated;
          }
          return line;
        });

        const renewLock = coversAllLines && s.lines.length > 0;
        if (changed) {
          set({
            lines: updatedLines,
            // Prices/availability moved: any promo quoted for the old basket
            // is stale and must be re-quoted (CartRepository does this right
            // after calling us) rather than committed by a racing quote.
            basketEpoch: s.basketEpoch + 1,
            ...(renewLock ? { priceLockExpiresAt: Date.now() + PRICE_LOCK_DURATION_MS } : {}),
          });
        } else if (renewLock) {
          set({
            priceLockExpiresAt: Date.now() + PRICE_LOCK_DURATION_MS,
          });
        }

        return { changed, messages };
      },

      reset: (storeId = null) =>
        set((s) => ({
          lines: [],
          storeId,
          promo: null,
          authoringUid: currentScopedUid(),
          basketEpoch: s.basketEpoch + 1,
          priceLockExpiresAt: null,
          status: "empty",
          error: null,
        })),
    }),
    {
      name: "burg.cart",
      // v6: payloads gain `authoringUid`; pre-v6 payloads have no author and
      // are cleared fail-closed by `migrate` below.
      version: 6,
      storage: createJSONStorage(() => {
        if (typeof window !== "undefined" && window.localStorage) return window.localStorage;
        const memoryStorage = new Map<string, string>();
        return {
          getItem: (key: string) => memoryStorage.get(key) ?? null,
          setItem: (key: string, value: string) => {
            memoryStorage.set(key, value);
          },
          removeItem: (key: string) => {
            memoryStorage.delete(key);
          },
          clear: () => {
            memoryStorage.clear();
          },
          length: memoryStorage.size,
          key: (index: number) => Array.from(memoryStorage.keys())[index] ?? null,
        } as Storage;
      }),
      skipHydration: true,
      partialize: (s) => ({
        storeId: s.storeId,
        lines: s.lines,
        promo: s.promo,
        priceLockExpiresAt: s.priceLockExpiresAt,
        // Fallback stamps carts seeded via setState (which bypass addLine's
        // stamping) so a written payload always carries an explicit author
        // instead of looking legacy on the next rehydrate.
        authoringUid: s.authoringUid ?? currentScopedUid(),
      }),
      merge: (persistedState, currentState) => {
        const persisted = (persistedState ?? {}) as Record<string, unknown>;
        const authoringUid = readPersistedAuthoringUid(persisted);
        // Same-version payloads never reach `migrate`, so the shared sanitizer
        // runs here too: malformed lines/modifiers/quantities/promo must be
        // scrubbed on EVERY rehydrate path.
        const sanitized = sanitizePersistedCart(persisted, { allowPromo: true });
        return {
          ...currentState,
          storeId: sanitized.storeId,
          lines: sanitized.lines,
          promo: sanitized.promo,
          priceLockExpiresAt: sanitized.priceLockExpiresAt,
          // The default shallow merge would keep the in-memory author when a
          // payload omits the field, making a legacy/tampered copy
          // indistinguishable from a guest-authored (null) cart. Normalize
          // explicitly so the rehydrate gate can fail closed.
          authoringUid,
        };
      },
      onRehydrateStorage: () => (state) => {
        if (!state) return;
        // Same-version payloads never reach `migrate`, so the author gate
        // runs here too. Clearing via the action (not mutation) makes
        // persist write the emptied cart back over the stored payload.
        if (shouldClearRehydratedCart(state.authoringUid, currentScopedUid())) {
          useCartStore.getState().clear();
          return;
        }
        state.status = initialStatus(state.lines);
      },
      migrate: (persisted, version) => {
        const anyPersisted = (persisted ?? {}) as Record<string, unknown>;
        // Author gate (see shouldClearRehydratedCart): legacy payloads with
        // no authoring uid — every pre-v6 `burg.cart` — fail closed, as does
        // a signed author's cart rehydrated under a different/no uid.
        const authoringUid = readPersistedAuthoringUid(anyPersisted);
        const currentUid = currentScopedUid();
        // Shared sanitizer: every version validates lines/modifiers/prices/
        // quantities. Pre-v5 promo shapes are still scrubbed to null; v5+
        // promos must be well-shaped or they are scrubbed too (the coupon code
        // is re-applied/re-checked via applyPromo on the live backend).
        const sanitized = sanitizePersistedCart(anyPersisted, { allowPromo: version >= 5 });
        if (shouldClearRehydratedCart(authoringUid, currentUid)) {
          return {
            storeId: null,
            lines: [],
            promo: null,
            priceLockExpiresAt: null,
            authoringUid: currentUid,
          } as Partial<CartState>;
        }
        return {
          storeId: sanitized.storeId,
          lines: sanitized.lines,
          promo: sanitized.promo,
          priceLockExpiresAt: sanitized.priceLockExpiresAt,
          authoringUid,
        } as Partial<CartState>;
      },
    },
  ),
);

// -- Account isolation --------------------------------------------------

/**
 * CUS-04 — the cart is persisted at the unscoped key `burg.cart`, so it used to
 * survive a sign-out and land in the NEXT account's cart on a shared device
 * (items, per-line notes and the promo code all leaked).
 *
 * The cart is deliberately NOT re-keyed per uid: a guest who builds a cart and
 * then signs in mid-flow must keep it ("guest cart preservation" is a product
 * behaviour with its own test). Instead the cart is dropped exactly when the
 * signed-in identity is lost or replaced:
 *   - uid A → null            (sign-out) ................ clear
 *   - uid A → uid B           (account switch) ........... clear
 *   - null  → uid A           (guest signs in) ........... keep
 *   - first observation       (cold start, session alive) . keep
 * Clearing writes an empty cart back through persist, so the plaintext
 * `burg.cart` entry is emptied too, not just the in-memory store.
 *
 * Cold start is additionally gated at rehydrate by the persisted
 * `authoringUid` (see `shouldClearRehydratedCart`): this listener only sees
 * uid *transitions*, so without the author stamp a cart written by account A
 * whose session died while the app was closed would be trusted by the first
 * observation above and appear for the next person on the device.
 */
let lastCartOwnerUid: string | null | undefined = undefined;

onAuthUidChange((uid) => {
  const previous = lastCartOwnerUid;
  lastCartOwnerUid = uid;
  // Cold start: rehydrate's authoring-uid gate has already dropped a signed
  // cart whose author differs from the current uid — what reaches here is
  // guest-authored or this account's own cart, which must survive.
  if (previous === undefined) return;
  // Guest → signed-in: carry-over must keep working.
  if (previous === null) return;
  if (uid === previous) return;
  useCartStore.getState().clear();
});

// -- Selectors ---------------------------------------------------------

export const selectItemCount = (s: CartState): number =>
  s.lines.reduce((sum, l) => sum + l.quantity, 0);

export const selectHasItems = (s: CartState): boolean => s.lines.length > 0;

export const selectCartStoreId = (s: CartState): string | null => s.storeId;

// -- Helpers -----------------------------------------------------------

const MAX_LINE_UNIT_PRICE = 100000;
const MAX_LINE_QUANTITY = 99;
const MAX_MODIFIER_DELTA = 100000;
const MAX_PROMO_DISCOUNT = 100000;

interface SanitizedPersistedCart {
  storeId: string | null;
  lines: CartLine[];
  promo: AppliedPromo | null;
  priceLockExpiresAt: number | null;
}

/** Validate one persisted modifier; any corrupt delta/identity rejects it. */
function sanitizeCartModifier(raw: unknown): CartModifier | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const m = raw as Record<string, unknown>;
  if (typeof m.groupId !== "string" || !m.groupId.trim()) return null;
  if (typeof m.optionId !== "string" || !m.optionId.trim()) return null;
  const rawDelta = m.priceDelta;
  // Matches live cart/reorder contracts: omitted (undefined) delta means no
  // surcharge; present-but-corrupt (null/string/NaN/overflow) rejects.
  const priceDelta =
    rawDelta === undefined
      ? 0
      : typeof rawDelta === "number" &&
          Number.isFinite(rawDelta) &&
          Math.abs(rawDelta) <= MAX_MODIFIER_DELTA
        ? rawDelta
        : null;
  if (priceDelta === null) return null;
  return {
    groupId: m.groupId,
    groupName: typeof m.groupName === "string" ? m.groupName : "",
    optionId: m.optionId,
    name: typeof m.name === "string" ? m.name : "",
    priceDelta,
  };
}

/**
 * Validate one persisted line. Malformed prices/quantities/ids and corrupt
 * modifiers reject the whole line fail-closed (never coerced with Number()).
 */
function sanitizeCartLine(raw: unknown): CartLine | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const l = raw as Record<string, unknown>;
  if (typeof l.lineId !== "string" || !l.lineId.trim()) return null;
  if (typeof l.productId !== "string" || !l.productId.trim()) return null;
  if (typeof l.name !== "string") return null;
  const unitPrice = l.unitPrice;
  if (
    typeof unitPrice !== "number" ||
    !Number.isFinite(unitPrice) ||
    unitPrice < 0 ||
    unitPrice > MAX_LINE_UNIT_PRICE
  ) {
    return null;
  }
  const quantity = l.quantity;
  if (
    typeof quantity !== "number" ||
    !Number.isInteger(quantity) ||
    quantity < 1 ||
    quantity > MAX_LINE_QUANTITY
  ) {
    return null;
  }
  const modifiers: CartModifier[] = [];
  if (l.modifiers !== undefined) {
    if (!Array.isArray(l.modifiers)) return null;
    for (const rawMod of l.modifiers) {
      const modifier = sanitizeCartModifier(rawMod);
      if (!modifier) return null;
      modifiers.push(modifier);
    }
  }

  type CartCustomization = NonNullable<CartLine["customizations"]>[number];
  let customizations: CartLine["customizations"] | undefined;
  if (l.customizations !== undefined) {
    if (!Array.isArray(l.customizations)) return null;
    const cleaned: CartCustomization[] = [];
    let customizationKind: "modifier" | "display" | null = null;
    for (const rawCustom of l.customizations) {
      if (!rawCustom || typeof rawCustom !== "object" || Array.isArray(rawCustom)) return null;
      const c = rawCustom as Record<string, unknown>;
      // customizations is a union: legacy display/price entries or the
      // CartModifier[] variant (no `price`, carries groupId/optionId/priceDelta).
      // A persisted array must stay one coherent variant.
      const kind = "groupId" in c || "optionId" in c ? "modifier" : "display";
      if (customizationKind !== null && customizationKind !== kind) return null;
      customizationKind = kind;
      if (kind === "modifier") {
        const modifier = sanitizeCartModifier(c);
        if (!modifier) return null;
        cleaned.push(modifier);
        continue;
      }
      const price = c.price;
      if (typeof price !== "number" || !Number.isFinite(price) || Math.abs(price) > 100000) {
        return null;
      }
      cleaned.push({
        ...(typeof c.groupName === "string" ? { groupName: c.groupName } : {}),
        ...(typeof c.optionName === "string" ? { optionName: c.optionName } : {}),
        ...(typeof c.name === "string" ? { name: c.name } : {}),
        price,
      });
    }
    customizations = cleaned as unknown as NonNullable<CartLine["customizations"]>;
  }

  const line: CartLine = {
    lineId: l.lineId,
    productId: l.productId,
    storeId: typeof l.storeId === "string" ? l.storeId : "",
    name: l.name,
    unitPrice,
    price: unitPrice,
    quantity,
    modifiers,
    availability: l.availability === "unavailable" ? "unavailable" : "available",
  };
  if (typeof l.id === "string" && l.id) line.id = l.id;
  if (typeof l.imageUrl === "string") line.imageUrl = l.imageUrl;
  if (typeof l.fallbackImageUrl === "string") line.fallbackImageUrl = l.fallbackImageUrl;
  if (typeof l.veg === "boolean") line.veg = l.veg;
  if (customizations !== undefined) line.customizations = customizations;
  if (typeof l.notes === "string") line.notes = l.notes;
  if (typeof l.unavailableReason === "string") {
    line.unavailableReason = l.unavailableReason;
  }
  if (l.meta && typeof l.meta === "object" && !Array.isArray(l.meta)) {
    line.meta = l.meta as Record<string, unknown>;
  }
  return line;
}

/** Persisted promos must be well-shaped; corrupt values scrub to null. */
function sanitizeAppliedPromo(raw: unknown): AppliedPromo | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.code !== "string" || !r.code.trim()) return null;
  const discount = r.discount;
  if (
    typeof discount !== "number" ||
    !Number.isFinite(discount) ||
    discount < 0 ||
    discount > MAX_PROMO_DISCOUNT
  ) {
    return null;
  }
  const promo: AppliedPromo = { code: r.code, discount };
  if (typeof r.offerId === "string") promo.offerId = r.offerId;
  if (typeof r.description === "string") promo.description = r.description;
  if (typeof r.savingsLabel === "string") promo.savingsLabel = r.savingsLabel;
  if (typeof r.type === "string") promo.type = r.type;
  return promo;
}

/**
 * Shared rehydrate sanitizer used by BOTH `merge` (same-version payloads) and
 * `migrate` (older payloads): only trusted store/lines/promo/lock fields are
 * copied; every line, modifier and the promo are validated fail-closed.
 */
function sanitizePersistedCart(
  persisted: Record<string, unknown>,
  options: { allowPromo: boolean },
): SanitizedPersistedCart {
  const record =
    persisted && typeof persisted === "object" && !Array.isArray(persisted)
      ? persisted
      : ({} as Record<string, unknown>);
  const rawStoreId = record.storeId;
  let cartStoreId = typeof rawStoreId === "string" && rawStoreId.trim() ? rawStoreId : null;
  const parsed: CartLine[] = [];
  if (Array.isArray(record.lines)) {
    for (const rawLine of record.lines) {
      const line = sanitizeCartLine(rawLine);
      if (line) parsed.push(line);
    }
  }
  // Legacy/corrupt payloads may omit the cart-level store id. Derive it from
  // the first stored line so the single-outlet invariant still applies instead
  // of silently keeping a mix of outlets with `storeId: null`.
  if (!cartStoreId) {
    cartStoreId = parsed.find((line) => line.storeId.trim())?.storeId ?? null;
  }
  const lines: CartLine[] = [];
  const seenLineIds = new Set<string>();
  for (const line of parsed) {
    // Rehydrate must preserve the same single-outlet invariant addLine
    // enforces at runtime, and duplicate line ids would make quantity/remove
    // act on several rows at once.
    if (seenLineIds.has(line.lineId)) continue;
    if (cartStoreId && line.storeId && line.storeId !== cartStoreId) continue;
    if (cartStoreId && !line.storeId) line.storeId = cartStoreId;
    seenLineIds.add(line.lineId);
    lines.push(line);
  }
  const storeId = lines.length > 0 ? cartStoreId : null;
  const lock = record.priceLockExpiresAt;
  const priceLockExpiresAt = typeof lock === "number" && Number.isFinite(lock) ? lock : null;
  return {
    storeId,
    lines,
    promo: options.allowPromo ? sanitizeAppliedPromo(record.promo) : null,
    priceLockExpiresAt,
  };
}

function signatureOf(line: CartLine): string {
  const mods = [...(line.modifiers ?? [])]
    .map((m) => `${m.groupId}:${m.optionId}`)
    .sort()
    .join("|");
  return `${line.productId}#${mods}#${(line.notes ?? "").trim()}`;
}
