/**
 * Firestore offline-persistence selection: IndexedDB-backed persistent cache
 * where the platform offers it, memory cache elsewhere (Node/jsdom tests,
 * IDB-locked WebViews). The decision helper is SDK-free so it is unit-testable
 * in Node; the wiring check pins `firebase.ts` to actually use it.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  buildFirestoreSettings,
  resolveFirestoreCacheKind,
} from "./firestoreCache";

const persistentSentinel = { kind: "persistent" } as never;
const memorySentinel = { kind: "memory" } as never;

describe("resolveFirestoreCacheKind", () => {
  it("chooses the persistent (IndexedDB) cache when IndexedDB exists", () => {
    expect(resolveFirestoreCacheKind(true)).toBe("persistent");
  });

  it("falls back to the memory cache without IndexedDB", () => {
    expect(resolveFirestoreCacheKind(false)).toBe("memory");
  });
});

describe("buildFirestoreSettings", () => {
  it("selects the persistent cache and keeps undefined-key compatibility", () => {
    const persistentCache = vi.fn(() => persistentSentinel);
    const memoryCache = vi.fn(() => memorySentinel);
    const { settings, cacheKind } = buildFirestoreSettings({
      hasIndexedDB: true,
      persistentCache,
      memoryCache,
    });
    expect(cacheKind).toBe("persistent");
    expect(persistentCache).toHaveBeenCalledTimes(1);
    expect(memoryCache).not.toHaveBeenCalled();
    expect(settings.localCache).toBe(persistentSentinel);
    expect(settings.ignoreUndefinedProperties).toBe(true);
  });

  it("selects the memory cache when IndexedDB is unavailable", () => {
    const persistentCache = vi.fn(() => persistentSentinel);
    const memoryCache = vi.fn(() => memorySentinel);
    const { settings, cacheKind } = buildFirestoreSettings({
      hasIndexedDB: false,
      persistentCache,
      memoryCache,
    });
    expect(cacheKind).toBe("memory");
    expect(persistentCache).not.toHaveBeenCalled();
    expect(memoryCache).toHaveBeenCalledTimes(1);
    expect(settings.localCache).toBe(memorySentinel);
  });

  it("leaves the cache setting unset when a factory throws (Vitest partial mock)", () => {
    const { settings, cacheKind } = buildFirestoreSettings({
      hasIndexedDB: false,
      memoryCache: () => {
        throw new Error('No "memoryLocalCache" export is defined on the mock');
      },
    });
    expect(cacheKind).toBe("memory");
    expect(settings.localCache).toBeUndefined();
  });

  it("leaves the cache setting unset when a factory is unavailable (partial SDK double)", () => {
    const { settings, cacheKind } = buildFirestoreSettings({
      hasIndexedDB: true,
      persistentCache: () => undefined,
      memoryCache: () => undefined,
    });
    expect(cacheKind).toBe("persistent");
    expect(settings.localCache).toBeUndefined();
    expect(settings.ignoreUndefinedProperties).toBe(true);
  });
});

describe("firebase.ts wiring", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const source = readFileSync(resolve(here, "firebase.ts"), "utf8");

  it("builds Firestore settings through the persistent/memory selector", () => {
    expect(source).toContain("persistentLocalCache");
    expect(source).toContain("persistentMultipleTabManager");
    expect(source).toContain("memoryLocalCache");
    expect(source).toContain("buildFirestoreSettings");
    expect(source).toContain("resolveFirestoreCacheKind");
    expect(source).toContain("initializeFirestore(app, firestoreSettings)");
  });

  it("guards the cache factories so partial firebase/firestore doubles degrade", () => {
    expect(source).toContain('typeof persistentLocalCache === "function"');
    expect(source).toContain('typeof memoryLocalCache === "function"');
  });
});
