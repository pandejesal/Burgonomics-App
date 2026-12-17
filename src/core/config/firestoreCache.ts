/**
 * Firestore local-cache selection, kept free of runtime SDK imports so the
 * decision is unit-testable in Node/jsdom (which have no IndexedDB) and so
 * partial `firebase/firestore` test doubles cannot break module load.
 *
 * Policy:
 * - IndexedDB available (real browsers, Capacitor WebViews): persistent
 *   cache, so order/feedback reads and writes survive offline restarts.
 * - No IndexedDB (Node, jsdom, locked-down WebViews): memory cache — the
 *   SDK default behaviour. Never pretend persistence exists where it can't.
 *
 * The persistent cache is per-device, not per-account: every identity exit
 * (logout, session expiry, non-auth bootstrap exit, account deletion, error
 * boundary reset) calls `clearPersistentFirestoreCache` (terminate +
 * clearIndexedDbPersistence, then reload because the terminated client cannot
 * be reused). Memory-cache environments no-op. Firestore security rules still
 * gate every network read; clearing prevents cached documents from a previous
 * account surviving on a shared device.
 */
import type { FirestoreLocalCache, FirestoreSettings } from "firebase/firestore";

export type FirestoreCacheKind = "persistent" | "memory";

export function resolveFirestoreCacheKind(hasIndexedDB: boolean): FirestoreCacheKind {
  return hasIndexedDB ? "persistent" : "memory";
}

export function buildFirestoreSettings(options: {
  hasIndexedDB: boolean;
  persistentCache?: () => FirestoreLocalCache | undefined;
  memoryCache?: () => FirestoreLocalCache | undefined;
}): { settings: FirestoreSettings; cacheKind: FirestoreCacheKind } {
  const cacheKind = resolveFirestoreCacheKind(options.hasIndexedDB);
  // Keep the SDK's undefined-key compatibility for optional leaves
  // (firebase.ts CUS-06); order creation itself is server-only.
  const settings: FirestoreSettings = { ignoreUndefinedProperties: true };
  // A factory returning undefined — or THROWING, as Vitest partial mocks do
  // when a named export (`memoryLocalCache`) is absent from the double —
  // leaves the setting unset so the SDK default applies instead of crashing
  // boot. The typeof guards in firebase.ts cannot cover the mock-throw case.
  let cache: FirestoreLocalCache | undefined;
  try {
    cache =
      cacheKind === "persistent" && options.persistentCache
        ? options.persistentCache()
        : options.memoryCache?.();
  } catch {
    cache = undefined;
  }
  // `FirestoreSettings.localCache` is the field the installed SDK reads
  // (a `localCacheSettings` key would be ignored and persistence silently
  // never enabled).
  if (cache) settings.localCache = cache;
  return { settings, cacheKind };
}
