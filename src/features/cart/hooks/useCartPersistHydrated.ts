import { useEffect, useState } from "react";
import { useCartStore } from "../state/cartStore";

/**
 * Minimal structural view of zustand's `persist` API. Methods are optional so
 * route unit tests that substitute `useCartStore` with a plain selector
 * function (no `persist` namespace) are handled without throwing: a store
 * double with no persistence layer has no hydration to await.
 */
export interface PersistHydrationLike {
  hasHydrated?: () => boolean;
  onFinishHydration?: (cb: () => void) => () => void;
}

function getCartPersistApi(): PersistHydrationLike | undefined {
  return (useCartStore as unknown as { persist?: PersistHydrationLike }).persist;
}

/**
 * Pure hydration read shared by the hook and non-React callers/tests:
 * - no `onFinishHydration` subscription surface → `true` (nothing to await);
 * - otherwise the store's own `hasHydrated()` flag.
 */
export function readPersistHydrated(persistApi: PersistHydrationLike | undefined): boolean {
  if (typeof persistApi?.onFinishHydration !== "function") return true;
  return persistApi.hasHydrated?.() ?? false;
}

/**
 * Tracks whether `useCartStore` has finished its ONE initial rehydrate from
 * `burg.cart` (`useCartStore.persist.rehydrate()`).
 *
 * Why this is NOT `useHydrated()`: `cartStore` sets `skipHydration: true` and
 * `__root.tsx` calls `persist.rehydrate()` only in the `finally` after async
 * auth `bootstrap()`. `useHydrated()` flips on the very first client mount, long
 * before the persisted lines are merged into the store. Zustand's
 * `onFinishHydration` fires on EVERY completed `hydrate()` pass — including
 * when storage is empty (`null` stored value) — and `hasHydrated()` is already
 * true when a later-mounting route subscribes after boot rehydrate finished.
 */
export function useCartPersistHydrated(): boolean {
  const [done, setDone] = useState<boolean>(() => readPersistHydrated(getCartPersistApi()));

  useEffect(() => {
    const persistApi = getCartPersistApi();
    if (typeof persistApi?.onFinishHydration !== "function") return;

    const unsubscribe = persistApi.onFinishHydration(() => setDone(true));
    // Close the race between the initial `useState` read and subscribing:
    // hydration may have finished (or `rehydrate()` resolved) in between.
    if (persistApi.hasHydrated?.()) {
      setDone(true);
    }
    return unsubscribe;
  }, []);

  return done;
}
