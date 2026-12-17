import { resolveOutletOpenState } from "@/core/constants/operatingHours";
import type { Store } from "@/features/stores/models/Store";

/**
 * One schedule verdict for every customer surface.
 *
 * StoreCard and the "nearest store" sheet used to read `store.isOpen` alone.
 * That flag is only the staff switch: it stays true after closing time, so the
 * UI said "Open" and "we can prep everything" while checkout refused the order.
 * The documented customer-app resolver folds staff close, store hours and the
 * admin-mirror hours together; this helper keeps both surfaces on it.
 */
export function resolveStoreOpenState(store: Store) {
  return resolveOutletOpenState({
    store: {
      hours: store.hours,
      isOpen: store.isOpen,
      storeStatusOverride: store.storeStatusOverride,
      storeStatusSource: store.storeStatusSource,
    },
    adminStore: store.adminStoreHours ? { hours: store.adminStoreHours } : undefined,
  });
}
