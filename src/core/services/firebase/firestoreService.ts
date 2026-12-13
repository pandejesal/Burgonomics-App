/**
 * Firestore service — centralized Firestore operations for the customer app.
 * All queries go through here for consistency and testability.
 *
 * Catalogue reads PROPAGATE failures. A permission denial, an index error or a
 * network failure must not look like an honestly empty catalogue — the caller
 * (homeService) translates the thrown error into its `HOME_UPSTREAM` failure so
 * Home can render an error state instead of a truthful-looking empty page.
 */

import { db } from "@/core/config/firebase";
import {
  collection,
  query,
  where,
  orderBy,
  limit,
  getDocs,
  getDoc,
  doc,
  Timestamp,
} from "firebase/firestore";
import type {
  Banner,
  MenuCategory,
  MenuItem,
  Offer,
  Combo,
  RecommendationItem,
  QuickReorderItem,
} from "@/features/home/models";
import { formatINR } from "@/core/utils/format";

/**
 * Result of the quick-reorder read. `degraded: true` means at least one
 * underlying orders query failed, so `items: []` + degraded is "couldn't
 * load" — NOT an honest empty history (`degraded: false` + `items: []`).
 */
export interface QuickReorderResult {
  items: QuickReorderItem[];
  degraded: boolean;
}

/**
 * Normalise any order timestamp shape to ISO, or null when unparseable:
 * Firestore Timestamp (`toDate()`/`toMillis()`), its serialised
 * `{seconds,nanoseconds}` / `{_seconds,_nanoseconds}` form, a `Date`, an
 * epoch number (seconds below 1e12, ms above — ordersStore parity), or a
 * date string. Never falls back to now(): an unknown date stays null so the
 * UI cannot dress it up as "just now".
 */
function toIsoString(value: unknown): string | null {
  try {
    if (typeof value === "string") {
      const ms = Date.parse(value);
      return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
    }
    if (typeof value === "number" && Number.isFinite(value)) {
      const d = new Date(value < 1e12 ? value * 1000 : value);
      return Number.isFinite(d.getTime()) ? d.toISOString() : null;
    }
    if (value instanceof Date) {
      return Number.isFinite(value.getTime()) ? value.toISOString() : null;
    }
    if (value && typeof value === "object") {
      const ts = value as {
        toDate?: unknown;
        toMillis?: unknown;
        seconds?: unknown;
        nanoseconds?: unknown;
        _seconds?: unknown;
        _nanoseconds?: unknown;
      };
      if (typeof ts.toDate === "function") {
        const d = (ts.toDate as () => Date).call(ts);
        if (d instanceof Date && Number.isFinite(d.getTime())) return d.toISOString();
      }
      if (typeof ts.toMillis === "function") {
        const ms = Number((ts.toMillis as () => number).call(ts));
        if (Number.isFinite(ms)) return new Date(ms).toISOString();
      }
      const seconds =
        typeof ts.seconds === "number"
          ? ts.seconds
          : typeof ts._seconds === "number"
            ? ts._seconds
            : undefined;
      if (seconds !== undefined) {
        const nanos =
          typeof ts.nanoseconds === "number"
            ? ts.nanoseconds
            : typeof ts._nanoseconds === "number"
              ? ts._nanoseconds
              : 0;
        const d = new Date(seconds * 1000 + Math.floor(nanos / 1_000_000));
        if (Number.isFinite(d.getTime())) return d.toISOString();
      }
    }
  } catch {
    return null;
  }
  return null;
}

/** Readable order payable total, or null when the doc carries none (never 0). */
function readTotal(order: any): number | null {
  for (const candidate of [order?.totals?.grandTotal, order?.total]) {
    if (typeof candidate === "number" && Number.isFinite(candidate)) return candidate;
  }
  return null;
}

export const firestoreService = {
  async getBanners(): Promise<any[]> {
    const snap = await getDocs(
      query(collection(db, "banners"), where("active", "==", true), orderBy("order", "asc")),
    );
    return snap.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
  },

  async getCategories(): Promise<any[]> {
    const snap = await getDocs(
      query(collection(db, "categories"), where("active", "==", true), orderBy("order", "asc")),
    );
    return snap.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
  },

  async getFeaturedOffers(): Promise<any[]> {
    const snap = await getDocs(
      query(
        collection(db, "offers"),
        where("active", "==", true),
        orderBy("priority", "desc"),
        limit(10),
      ),
    );
    return snap.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
  },

  async getBestSellers(storeId: string): Promise<any[]> {
    const snap = await getDocs(
      query(
        collection(db, "products"),
        where("branchId", "==", storeId),
        where("isBestSeller", "==", true),
        where("inStock", "==", true),
        limit(10),
      ),
    );
    return snap.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
  },

  async getPopularCombos(storeId: string): Promise<any[]> {
    const snap = await getDocs(
      query(
        collection(db, "combos"),
        where("branchId", "==", storeId),
        where("inStock", "==", true),
        limit(10),
      ),
    );
    return snap.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
  },

  async getRecommendations(storeId: string): Promise<any[]> {
    // The `recommendations` composite index (storeId + active + priority) is
    // deployed, so an index error here is a real failure worth surfacing.
    const snap = await getDocs(
      query(
        collection(db, "recommendations"),
        where("storeId", "==", storeId),
        where("active", "==", true),
        orderBy("priority", "desc"),
        limit(10),
      ),
    );
    return snap.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
  },

  async getQuickReorder(userId: string): Promise<QuickReorderResult> {
    // Real reorder rail: the customer's most recent orders (either id
    // shape — customerId new docs, userId legacy), newest first. Honest
    // empty history yields { items: [], degraded: false }, never fabricated
    // orders. A failed query must not masquerade as that empty rail: any
    // failure flags `degraded` (partial results from the surviving field
    // query are still returned, labelled as such).
    if (!userId) return { items: [], degraded: false };
    const seen = new Set<string>();
    const out: QuickReorderItem[] = [];
    let degraded = false;
    for (const field of ["customerId", "userId"] as const) {
      if (out.length >= 5) break;
      let snap;
      try {
        snap = await getDocs(
          query(
            collection(db, "orders"),
            where(field, "==", userId),
            orderBy("createdAt", "desc"),
            limit(10),
          ),
        );
      } catch {
        degraded = true;
        continue;
      }
      for (const d of snap.docs) {
        if (out.length >= 5 || seen.has(d.id)) continue;
        seen.add(d.id);
        const o = d.data() as any;
        const items = Array.isArray(o.items) ? o.items : [];
        const firstName =
          typeof items[0]?.name === "string" && items[0].name ? items[0].name : "Order";
        const extra = items.length > 1 ? ` +${items.length - 1} more` : "";
        const storeName =
          typeof o.store?.name === "string" && o.store.name ? o.store.name : undefined;
        const total = readTotal(o);
        const placedAt = toIsoString(o.createdAt) ?? toIsoString(o.placedAt);
        out.push({
          id: d.id,
          orderId: d.id,
          title: `${firstName}${extra}`,
          subtitle: storeName ?? "",
          total,
          totalLabel: total === null ? "Total unavailable" : formatINR(total),
          placedAt,
        });
      }
    }
    return { items: out, degraded };
  },
};
