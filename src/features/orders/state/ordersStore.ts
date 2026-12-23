/**
 * ordersStore — persisted client cache for orders and a transient
 * pointer to the "active" order (most recent, still being tracked).
 *
 * TanStack Query owns freshness in the real backend. This store is
 * for cross-screen continuity (Home → Track button, Confirmation ↔
 * History) and offline reads of previously fetched orders.
 *
 * Loop 36/120 privacy (finding 6): orders carry addresses, phone numbers
 * and item history, so persistence is scoped per signed-in user (guests
 * keep the legacy key). On identity change the in-memory map resets and
 * rehydrates from the new scope — a device shared between accounts must
 * never show user A's orders to user B. STRICT scoping: no legacy-key
 * fallback read (the legacy key may hold another account's orders).
 */
import { create } from "zustand";
import { persist, createJSONStorage } from "zustand/middleware";
import type { Order } from "@/features/orders/models";
import { sanitizeOrderSecrets } from "@/features/orders/utils/orderSecrets";
import {
  scopedNamespacedStorage,
  browserOrMemoryStorage,
  onAuthUidChange,
  readScopedPersisted,
} from "@/features/auth/utils/scopedPersistence";

interface OrdersState {
  byId: Record<string, Order>;
  ids: string[];
  activeOrderId: string | null;

  upsert: (order: Order) => void;
  remove: (id: string) => void;
  setActiveOrderId: (id: string | null) => void;
  clearAll: () => void;
}

/**
 * Terminal check for the cache's out-of-order guard. Kept inline (no import
 * of paymentState/status catalog) so this boot-closure chunk stays tiny;
 * boundary/display consumers resolve the full status via resolveOrderStatus.
 */
const TERMINAL_STATUS = /^(?:DELIVERED|PICKED_UP|COMPLETED|CANCELLED|CANCELED|REFUNDED|FAILED)$/;

/**
 * Bound on the persisted order cache. Every fetched/mutated order doc is
 * retained per account and ordinary logout deliberately keeps scoped rows, so
 * with no cap a long-lived device grew one ever-larger localStorage value until
 * the quota was exhausted (and every later store write threw). Detail/track
 * screens hold their own copy and History reads the server list, so evicting
 * the OLDEST cached ids only loses offline reads of long-past orders.
 */
export const MAX_CACHED_ORDERS = 100;

function isTerminalStatus(status: unknown): boolean {
  const code = typeof status === "string" ? status : (status as { code?: unknown } | null)?.code;
  // A code-only meta object ({code:"DELIVERED"}) is terminal too: a terminal
  // record never regresses, and the catalog would resolve the code the same.
  return (
    (status as { terminal?: unknown } | null)?.terminal === true ||
    (typeof code === "string" && TERMINAL_STATUS.test(code.trim().toUpperCase()))
  );
}

/**
 * Compare two unknown updatedAt stamps (ISO string | epoch number, seconds or
 * milliseconds | Firestore Timestamp, including the `{seconds,nanoseconds}`
 * form the persisted cache round-trips through JSON). Returns null whenever
 * either side is missing/uncomparable — the caller then keeps the incoming
 * write (legacy parity: no guard can block what we cannot rank).
 */
function updatedAtMs(value: unknown): number | null {
  try {
    if (typeof value === "number" && Number.isFinite(value)) {
      // Normalise seconds-vs-ms: anything < 1e12 is seconds.
      return value < 1e12 ? value * 1000 : value;
    }
    if (typeof value === "string" && value.length >= 8) {
      const ms = Date.parse(value);
      return Number.isFinite(ms) ? ms : null;
    }
    const ts = value as
      { toMillis?: unknown; seconds?: unknown; nanoseconds?: unknown } | undefined;
    if (ts && typeof ts.toMillis === "function")
      return Number((ts.toMillis as () => number).call(ts));
    if (ts && typeof ts.seconds === "number") {
      const nanos = typeof ts.nanoseconds === "number" ? ts.nanoseconds : 0;
      return ts.seconds * 1000 + Math.floor(nanos / 1_000_000);
    }
  } catch {
    return null;
  }
  return null;
}

export const useOrdersStore = create<OrdersState>()(
  persist(
    (set) => ({
      byId: {},
      ids: [],
      activeOrderId: null,

      upsert: (incoming) =>
        set((s) => {
          // Persistence boundary: the handover-code family never enters the
          // cache (a raw order doc can carry it top-level or in payment/meta),
          // so it can never be written to storage either.
          const order = sanitizeOrderSecrets(incoming);
          const existing = s.byId[order.id];
          // STRESS SWEEP 2026-10-24 (I): ordersStore upserts can land out of
          // order — a slower one-shot `getOrder` read resolving AFTER a newer
          // server-written upsert (finalizePaidOrder / cancelOrder /
          // markPaymentFailed / setWhatsappOptIn) used to clobber the newer
          // status. Two fail-closed guards:
          //   1) a TERMINAL record never regresses to a non-terminal one;
          //   2) when both stamps are comparable, an older snapshot loses.
          // Absent/uncomparable stamps keep the incoming write (original
          // behavior), so this guard can never strand a legal update.
          // Scope (verified): this ranks ordersStore writes only. Order
          // History renders `listOrders` output directly and detail/track
          // keep their own `getOrder` result in local state, so their
          // ordering is NOT covered here. Snapshots whose stamps come from
          // different clocks (client-written creation stamp vs a server
          // serverTimestamp status write) are also not rankable — that
          // provenance gap is tracked separately.
          if (existing) {
            const existingTerminal = isTerminalStatus(existing.status);
            const incomingTerminal = isTerminalStatus(order.status);
            if (existingTerminal && !incomingTerminal) {
              return s;
            }
            const existingMs = updatedAtMs(existing.updatedAt);
            const incomingMs = updatedAtMs(order.updatedAt);
            if (existingMs !== null && incomingMs !== null && existingMs > incomingMs) {
              return s;
            }
          }
          const exists = order.id in s.byId;
          if (exists) {
            return {
              byId: { ...s.byId, [order.id]: order },
              ids: s.ids,
              activeOrderId:
                isTerminalStatus(order.status) && s.activeOrderId === order.id
                  ? null
                  : s.activeOrderId,
            };
          }
          // New row: prepend, then evict the oldest so the persisted map stays
          // bounded (see MAX_CACHED_ORDERS).
          const nextIds = [order.id, ...s.ids].slice(0, MAX_CACHED_ORDERS);
          const nextById: Record<string, Order> = {};
          for (const id of nextIds) {
            const row = id === order.id ? order : s.byId[id];
            if (row) nextById[id] = row;
          }
          const activeOrderId =
            isTerminalStatus(order.status) && s.activeOrderId === order.id
              ? null
              : // An evicted active order must not leave a dangling pointer.
                s.activeOrderId && nextById[s.activeOrderId]
                ? s.activeOrderId
                : null;
          return {
            byId: nextById,
            ids: nextIds.filter((id) => id in nextById),
            activeOrderId,
          };
        }),

      remove: (id) =>
        set((s) => {
          const { [id]: _dropped, ...rest } = s.byId;
          return {
            byId: rest,
            ids: s.ids.filter((x) => x !== id),
            activeOrderId: s.activeOrderId === id ? null : s.activeOrderId,
          };
        }),

      setActiveOrderId: (id) => set({ activeOrderId: id }),
      clearAll: () => set({ byId: {}, ids: [], activeOrderId: null }),
    }),
    {
      name: "burg.orders",
      version: 1,
      storage: createJSONStorage(() => scopedNamespacedStorage(browserOrMemoryStorage())),
      skipHydration: true,
      partialize: (s) => ({
        byId: s.byId,
        ids: s.ids,
        activeOrderId: s.activeOrderId,
      }),
    },
  ),
);

// Loop 36/120: re-scope on identity change — never carry user A's orders
// into user B's session. The incoming scope is read FIRST and set directly
// (poisoning-safe read; see readScopedPersisted).
interface ScopedOrders {
  byId: Record<string, Order>;
  ids: string[];
  activeOrderId: string | null;
}

const ORDERS_EMPTY: ScopedOrders = { byId: {}, ids: [], activeOrderId: null };

function readOrdersScope(uid: string | null): ScopedOrders {
  return readScopedPersisted<ScopedOrders>(
    "burg.orders",
    uid,
    (state) => {
      // Rows come from device storage that may predate a shape change (or be
      // hand-edited): validate each entry instead of trusting the cast. A row
      // that is not an object is dropped; consumers resolve status through
      // resolveOrderStatus at render/boundary time, so no full status helper is
      // pulled into this boot-closure chunk.
      const rawById = state.byId;
      const byId: Record<string, Order> = {};
      if (rawById && typeof rawById === "object" && !Array.isArray(rawById)) {
        for (const [id, row] of Object.entries(rawById)) {
          if (!row || typeof row !== "object" || Array.isArray(row)) continue;
          const order = sanitizeOrderSecrets(row as Order);
          // An id-less row used to be kept under its key, then crashed
          // `order.id.slice` in the history card and track route. Require the
          // row's id to match the key it was stored under.
          if (id && order.id === id) byId[id] = order;
        }
      }
      const ids = Array.isArray(state.ids)
        ? state.ids.filter((id): id is string => typeof id === "string" && id in byId)
        : Object.keys(byId);
      const activeOrderId =
        typeof state.activeOrderId === "string" && state.activeOrderId in byId
          ? state.activeOrderId
          : null;
      return { byId, ids, activeOrderId };
    },
    ORDERS_EMPTY,
  );
}

onAuthUidChange((uid) => {
  useOrdersStore.setState(readOrdersScope(uid));
});

// -- Selectors --------------------------------------------------------

export const selectOrderById =
  (id: string | null | undefined) =>
  (s: OrdersState): Order | null =>
    id ? (s.byId[id] ?? null) : null;

export const selectAllOrders = (s: OrdersState): Order[] =>
  s.ids.map((id) => s.byId[id]).filter(Boolean) as Order[];
