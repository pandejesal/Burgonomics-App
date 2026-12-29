/**
 * `clearPersistentFirestoreCache()` outcome contract:
 * - happy path: terminate THEN clearIndexedDbPersistence → { cleared: true, terminated: true };
 * - multi-tab IndexedDB lock (`clearIndexedDbPersistence` rejects AFTER
 *   `terminate` succeeded): { cleared: false, terminated: true } — callers must
 *   still reload because module `db` is already terminated;
 * - `terminate` failure: { cleared: false, terminated: false } and memo reset so
 *   a later retry can attempt termination again;
 * - non-persistent / non-browser environments no-op with both flags false.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fsMock = vi.hoisted(() => ({
  terminate: vi.fn(async () => undefined),
  clearIndexedDbPersistence: vi.fn(async () => undefined),
}));

vi.mock("firebase/app", () => ({
  initializeApp: vi.fn(() => ({ name: "[DEFAULT]" })),
}));

vi.mock("firebase/auth", () => ({
  browserLocalPersistence: {},
  browserSessionPersistence: {},
  getAuth: vi.fn(() => ({ currentUser: null })),
  indexedDBLocalPersistence: {},
  initializeAuth: vi.fn(() => ({ currentUser: null })),
}));

vi.mock("firebase/firestore", () => ({
  getFirestore: vi.fn(() => ({ __db: "fallback" })),
  initializeFirestore: vi.fn(() => ({ __db: "primary" })),
  memoryLocalCache: vi.fn(() => ({ kind: "memory" })),
  persistentLocalCache: vi.fn(() => ({ kind: "persistent" })),
  persistentMultipleTabManager: vi.fn(() => ({ kind: "multi-tab" })),
  terminate: (...args: unknown[]) => fsMock.terminate(...(args as [])),
  clearIndexedDbPersistence: (...args: unknown[]) =>
    fsMock.clearIndexedDbPersistence(...(args as [])),
}));

vi.mock("@capacitor/core", () => ({
  Capacitor: { isNativePlatform: () => false },
}));

const envRecord = import.meta.env as Record<string, string | undefined>;
const ENV_KEYS = [
  "VITE_FIREBASE_API_KEY",
  "VITE_FIREBASE_AUTH_DOMAIN",
  "VITE_FIREBASE_PROJECT_ID",
  "VITE_FIREBASE_STORAGE_BUCKET",
  "VITE_FIREBASE_MESSAGING_SENDER_ID",
  "VITE_FIREBASE_APP_ID",
];

async function loadFreshModule(withIndexedDB = true, withWindow = true) {
  for (const key of ENV_KEYS) envRecord[key] = "test-value";
  vi.stubGlobal("indexedDB", withIndexedDB ? { open: vi.fn() } : undefined);
  vi.stubGlobal(
    "window",
    withWindow ? { location: { hostname: "localhost", reload: vi.fn() } } : undefined,
  );
  vi.resetModules();
  return import("./firebase");
}

beforeEach(() => {
  vi.clearAllMocks();
  fsMock.terminate.mockResolvedValue(undefined);
  fsMock.clearIndexedDbPersistence.mockResolvedValue(undefined);
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("clearPersistentFirestoreCache", () => {
  it("terminates before clearing IndexedDB and memoizes { cleared: true, terminated: true }", async () => {
    const mod = await loadFreshModule(true, true);
    expect(mod.firestoreCacheKind).toBe("persistent");

    const [first, second] = await Promise.all([
      mod.clearPersistentFirestoreCache(),
      mod.clearPersistentFirestoreCache(),
    ]);

    expect(first).toEqual({ cleared: true, terminated: true });
    expect(second).toEqual({ cleared: true, terminated: true });
    expect(fsMock.terminate).toHaveBeenCalledTimes(1);
    expect(fsMock.clearIndexedDbPersistence).toHaveBeenCalledTimes(1);
    const terminateOrder = fsMock.terminate.mock.invocationCallOrder[0];
    const clearOrder = fsMock.clearIndexedDbPersistence.mock.invocationCallOrder[0];
    expect(terminateOrder).toBeLessThan(clearOrder);
  });

  it("reports terminated: true when clearIndexedDbPersistence rejects after terminate (multi-tab lock)", async () => {
    fsMock.clearIndexedDbPersistence.mockRejectedValueOnce(
      new Error("Failed to get persistence access: failed-precondition"),
    );
    const mod = await loadFreshModule(true, true);

    const result = await mod.clearPersistentFirestoreCache();
    expect(result).toEqual({ cleared: false, terminated: true });
    expect(fsMock.terminate).toHaveBeenCalledTimes(1);
    expect(fsMock.clearIndexedDbPersistence).toHaveBeenCalledTimes(1);

    // Memoized for this JS context (callers reload rather than re-terminating).
    const again = await mod.clearPersistentFirestoreCache();
    expect(again).toEqual({ cleared: false, terminated: true });
    expect(fsMock.terminate).toHaveBeenCalledTimes(1);
  });

  it("resets the memo when terminate itself fails so a retry can re-attempt", async () => {
    fsMock.terminate.mockRejectedValueOnce(new Error("terminate boom"));
    const mod = await loadFreshModule(true, true);

    const failed = await mod.clearPersistentFirestoreCache();
    expect(failed).toEqual({ cleared: false, terminated: false });
    expect(fsMock.clearIndexedDbPersistence).not.toHaveBeenCalled();

    const retried = await mod.clearPersistentFirestoreCache();
    expect(retried).toEqual({ cleared: true, terminated: true });
    expect(fsMock.terminate).toHaveBeenCalledTimes(2);
    expect(fsMock.clearIndexedDbPersistence).toHaveBeenCalledTimes(1);
  });

  it("no-ops without terminating when IndexedDB is absent or window is undefined", async () => {
    const noIdb = await loadFreshModule(false, true);
    expect(noIdb.firestoreCacheKind).toBe("memory");
    await expect(noIdb.clearPersistentFirestoreCache()).resolves.toEqual({
      cleared: false,
      terminated: false,
    });
    expect(fsMock.terminate).not.toHaveBeenCalled();

    const noWindow = await loadFreshModule(true, false);
    await expect(noWindow.clearPersistentFirestoreCache()).resolves.toEqual({
      cleared: false,
      terminated: false,
    });
    expect(fsMock.terminate).not.toHaveBeenCalled();
  });
});
