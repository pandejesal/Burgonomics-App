/**
 * Store domain model. Repositories map wire DTOs to this shape; UI
 * code consumes this model exclusively.
 */
export interface StoreHours {
  open: string; // "HH:mm"
  close: string; // "HH:mm"
}

export interface StoreSupport {
  delivery: boolean;
  takeaway: boolean;
  dineIn: boolean;
}

/**
 * Order fulfillment method. Owned by the Stores feature — a
 * fulfillment method is only meaningful in the context of a store's
 * `supports` capability set. Re-exported from `cart/models` so
 * existing cart imports continue to work.
 */
export type Fulfillment = "delivery" | "takeaway" | "dinein";

export interface Store {
  id: string;
  name: string;
  address: string;
  /** City from the store doc — `""` when absent (search-filter safe, never a default city). */
  city: string;
  /** Area/locality from the store doc — `""` when absent; UI hides empty areas. */
  area: string;
  lat: number;
  lng: number;
  phone: string;
  imageUrl: string | null;
  /**
   * Operating hours from the store doc. `null` when the doc carries no
   * (or malformed) hours — no default schedule is ever invented, so
   * readers must null-guard and fall back to "hours unavailable".
   */
  hours: StoreHours | null;
  /**
   * Which document supplied {@link hours}. Absent on rows persisted before the
   * field existed (treated as `"store"`). `"admin_store"` means this outlet was
   * only ever seeded in the partner mirror (`admin_stores/{id}`), which is the
   * same precedence the ordering gate applies server-side.
   */
  hoursSource?: "store" | "admin_store";
  /**
   * `admin_stores/{id}.hours`, read only when the storefront doc carries no
   * usable hours. `null`/absent means the mirror had none either, or the
   * lookup failed — readers then fall back to the documented default window.
   * Kept separate from {@link hours} so the gate reports the real source.
   */
  adminStoreHours?: StoreHours | null;
  /**
   * Staff close flag, copied from the storefront doc. The server stamps it
   * together with `isOpen: false`, but the flag alone is authoritative for the
   * ordering gate (`storeStatusOverride === true` beats any configured hours),
   * so a partially written doc cannot silently reopen a closed outlet.
   */
  storeStatusOverride?: boolean;
  /**
   * Who stamped {@link storeStatusOverride} (`"manual"` staff close vs
   * `"petpooja"` POS-owned marker). The ordering gate treats a
   * petpooja-sourced marker as NOT a staff close, mirroring the server.
   */
  storeStatusSource?: string;
  /**
   * Open-state as the store doc states it. `undefined` when the doc carries
   * neither an `isOpen` boolean nor `status: "CLOSED"` — unknown is modelled
   * explicitly so no reader can present it as "open" (or "closed") without
   * saying so. Readers must tri-state, e.g. `isOpen === true ? … : isOpen ===
   * false ? … : "Hours unavailable"`.
   */
  isOpen: boolean | undefined;
  isBusy: boolean;
  isRecentlyOpened: boolean;
  supports: StoreSupport;
  /**
   * Real delivery ETA in minutes, only from the store doc's `etaMinutes`.
   * `null` when absent — kitchen prep time is NOT a delivery estimate, so
   * readers must never present prep as a promise about arrival.
   */
  etaMinutes: number | null;
  /** Kitchen prep time in minutes (`minPrepMinutes`). Shown as prep, never as a delivery ETA. */
  prepEtaMinutes?: number | null;
  /** Estimated preparation / pickup time in minutes (for takeaway & dine-in). `null` when the doc omits it. */
  pickupEtaMinutes?: number | null;
  /**
   * Delivery fee placeholder in INR. Repository-driven — real value
   * arrives from PETPOOJA / pricing engine at checkout.
   */
  deliveryFee?: number;
  /** Distance from the user in km. Populated by repository when coords are provided. */
  distanceKm?: number;
  /**
   * Whether the outlet currently accepts online orders, from
   * `GET /stores/:storeId/checkout-config`. `null`/absent means "not stated"
   * (endpoint unavailable or not yet fetched) — readers must never infer it
   * from any outlet id. Only an explicit `false` may be shown to the customer
   * as "online ordering unavailable".
   */
  acceptsOnline?: boolean | null;
  /**
   * Delivery radius in km, only when the store doc actually provides it.
   * `null`/absent means "unknown" — runtime logic may fall back to
   * `DEFAULT_DELIVERY_RADIUS_KM`, but UI must never display the fallback
   * as a fact.
   */
  deliveryRadiusKm?: number | null;
  /** Store-specific pricing configuration overrides */
  pricing?: {
    gstRate?: number;
    packingChargePerItem?: number;
    deliveryFeeFlat?: number;
    freeDeliveryThreshold?: number;
    minOrderAmount?: number;
  } | null;
}

/**
 * Legacy alias kept for cross-feature imports written before the full
 * store model existed. New code should reference `Store` directly.
 */
export type StoreLocation = Store;
