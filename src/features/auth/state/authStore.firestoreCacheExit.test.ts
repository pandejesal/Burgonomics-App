/**
 * Identity-exit Firestore persistence purge:
 * - whenever `terminate(db)` ran (`terminated: true`), reload into a fresh JS
 *   context even if IndexedDB `clearIndexedDbPersistence` failed (`cleared:
 *   false` because another tab holds IndexedDB open), otherwise the guest SPA
 *   is stranded on a terminated `db`;
 * - keep `burg.last_auth_uid` when the disk clear failed so cold-boot guest
 *   recovery retries, drop it when `cleared: true`;
 * - module-level `reloadTriggered` prevents double reloads from concurrent
 *   logout/expireSession calls; cold-boot recovery reloads at most once per tab
 *   session (sessionStorage guard) when IndexedDB stays locked;
 * - non-persistent (`firestoreCacheKind !== "persistent"`) environments do not
 *   reload and clear the marker as before.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthRepository } from "@/features/auth/repositories/AuthRepository";

const fixture = vi.hoisted(() => ({
  clearPersistentFirestoreCache: vi.fn(),
  firestoreCacheKind: "persistent" as "persistent" | "memory",
}));

vi.mock("@/core/config/firebase", () => ({
  get auth() {
    return { currentUser: null };
  },
  db: {},
  get firestoreCacheKind() {
    return fixture.firestoreCacheKind;
  },
  clearPersistentFirestoreCache: (...args: unknown[]) =>
    fixture.clearPersistentFirestoreCache(...(args as [])),
}));

vi.mock("@/features/profile/repositories/ProfileRepository", () => ({
  profileRepository: {
    clearCache: vi.fn(),
    refresh: vi.fn(async () => ({ success: true, data: null })),
  },
}));

vi.mock("@/features/notifications/services/notificationsService", () => ({
  notificationsService: {
    unlinkUserFromDeviceToken: vi.fn(async () => ({ success: true, data: null })),
    linkUserToDeviceToken: vi.fn(async () => ({ success: true, data: null })),
  },
}));

vi.mock("@/shared/platform/pushNotifications", () => ({
  getCachedDeviceToken: () => null,
  clearCachedDeviceToken: vi.fn(),
}));

vi.mock("@/core/storage/secureStorage", () => ({
  secureStorage: {
    get: vi.fn(async () => null),
    set: vi.fn(async () => {}),
    remove: vi.fn(async () => {}),
  },
  SECURE_KEYS: {
    ACCESS_TOKEN: "access",
    REFRESH_TOKEN: "refresh",
    USER: "user",
  },
  scrubLegacyWebTokens: vi.fn(),
}));

import {
  __resetFirestoreCacheReloadGuardForTests,
  __setAuthRepositoryForTests,
  useAuthStore,
} from "./authStore";

const LAST_AUTH_UID_KEY = "burg.last_auth_uid";
const SESSION_EXPIRED_NOTICE_KEY = "burgonomics.session_expired_notice";
const USER_A = { id: "uid_a", phone: "+919820000001", name: "User A" };

function fakeRepository(): AuthRepository {
  return {
    logout: vi.fn(async () => ({ success: true, data: null })),
    cancelChallenge: vi.fn(),
  } as unknown as AuthRepository;
}

function createMemoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (key: string) => (data.has(key) ? data.get(key)! : null),
    key: (index: number) => Array.from(data.keys())[index] ?? null,
    removeItem: (key: string) => {
      data.delete(key);
    },
    setItem: (key: string, value: string) => {
      data.set(key, String(value));
    },
  };
}

let reloadSpy: ReturnType<typeof vi.fn>;
let localStorageStub: Storage;
let sessionStorageStub: Storage;

beforeEach(() => {
  // Node environment: plain global stubs (jsdom locks `window` and `location.reload`).
  reloadSpy = vi.fn();
  localStorageStub = createMemoryStorage();
  sessionStorageStub = createMemoryStorage();
  vi.stubGlobal("localStorage", localStorageStub);
  vi.stubGlobal("sessionStorage", sessionStorageStub);
  vi.stubGlobal("window", {
    localStorage: localStorageStub,
    sessionStorage: sessionStorageStub,
    location: { reload: reloadSpy },
  });

  __resetFirestoreCacheReloadGuardForTests();
  fixture.firestoreCacheKind = "persistent";
  fixture.clearPersistentFirestoreCache.mockReset();
  __setAuthRepositoryForTests(fakeRepository());
  useAuthStore.setState({
    status: "idle",
    user: null,
    accessToken: null,
    refreshToken: null,
    challenge: null,
    isBootstrapped: false,
    error: null,
  });
});

afterEach(() => {
  __setAuthRepositoryForTests(null);
  vi.unstubAllGlobals();
  useAuthStore.setState({ status: "idle", user: null, isBootstrapped: false });
});

describe("logout / session expiry reload when Firestore client is terminated", () => {
  it("logout reloads even when clearIndexedDbPersistence failed after terminate, keeping last_auth_uid for recovery", async () => {
    fixture.clearPersistentFirestoreCache.mockResolvedValue({
      cleared: false,
      terminated: true,
    });
    localStorage.setItem(LAST_AUTH_UID_KEY, USER_A.id);
    useAuthStore.setState({
      status: "authenticated",
      user: USER_A,
      accessToken: "tok",
      refreshToken: "ref",
      isBootstrapped: true,
    });

    await useAuthStore.getState().logout();

    expect(useAuthStore.getState().status).toBe("guest");
    expect(reloadSpy).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(LAST_AUTH_UID_KEY)).toBe(USER_A.id);
  });

  it("drops last_auth_uid and reloads once when the cache actually cleared (concurrent logouts guarded)", async () => {
    fixture.clearPersistentFirestoreCache.mockResolvedValue({
      cleared: true,
      terminated: true,
    });
    localStorage.setItem(LAST_AUTH_UID_KEY, USER_A.id);
    useAuthStore.setState({
      status: "authenticated",
      user: USER_A,
      accessToken: "tok",
      refreshToken: "ref",
      isBootstrapped: true,
    });

    await Promise.all([useAuthStore.getState().logout(), useAuthStore.getState().logout()]);

    expect(reloadSpy).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(LAST_AUTH_UID_KEY)).toBeNull();
  });

  it("does NOT reload when nothing was terminated on persistent or memory cache", async () => {
    // Persistent device, but terminate failed (cleared: false, terminated: false).
    fixture.clearPersistentFirestoreCache.mockResolvedValue({
      cleared: false,
      terminated: false,
    });
    const reload1 = reloadSpy;
    localStorage.setItem(LAST_AUTH_UID_KEY, USER_A.id);
    useAuthStore.setState({
      status: "authenticated",
      user: USER_A,
      accessToken: "tok",
      refreshToken: "ref",
    });

    await useAuthStore.getState().logout();
    expect(reload1).not.toHaveBeenCalled();
    expect(localStorage.getItem(LAST_AUTH_UID_KEY)).toBe(USER_A.id);

    // Memory cache: { cleared: false, terminated: false } clears marker, no reload.
    fixture.firestoreCacheKind = "memory";
    useAuthStore.setState({
      status: "authenticated",
      user: USER_A,
      accessToken: "tok",
      refreshToken: "ref",
    });
    await useAuthStore.getState().logout();
    expect(reload1).not.toHaveBeenCalled();
    expect(localStorage.getItem(LAST_AUTH_UID_KEY)).toBeNull();
  });

  it("supports legacy boolean-returning clear mocks (true reloads, false on memory does not)", async () => {
    fixture.clearPersistentFirestoreCache.mockResolvedValueOnce(true);
    localStorage.setItem(LAST_AUTH_UID_KEY, USER_A.id);
    useAuthStore.setState({ status: "authenticated", user: USER_A });
    await useAuthStore.getState().logout();
    expect(reloadSpy).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(LAST_AUTH_UID_KEY)).toBeNull();

    fixture.firestoreCacheKind = "memory";
    fixture.clearPersistentFirestoreCache.mockResolvedValueOnce(false);
    useAuthStore.setState({ status: "authenticated", user: USER_A });
    await useAuthStore.getState().logout();
    expect(reloadSpy).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(LAST_AUTH_UID_KEY)).toBeNull();
  });

  it("expireSession reloads when terminated despite failed IndexedDB clear and keeps the expired notice", async () => {
    fixture.clearPersistentFirestoreCache.mockResolvedValue({
      cleared: false,
      terminated: true,
    });
    localStorage.setItem(LAST_AUTH_UID_KEY, USER_A.id);
    useAuthStore.setState({
      status: "authenticated",
      user: USER_A,
      accessToken: "tok",
      refreshToken: "ref",
      isBootstrapped: true,
    });

    const ok = await useAuthStore.getState().expireSession();
    expect(ok).toBe(true);
    expect(reloadSpy).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem(SESSION_EXPIRED_NOTICE_KEY)).toBe("1");
    expect(localStorage.getItem(LAST_AUTH_UID_KEY)).toBe(USER_A.id);
  });
});

describe("cold-boot guest cache recovery when termination leaves IndexedDB on disk", () => {
  async function bootGuest() {
    useAuthStore.setState({ isBootstrapped: false, status: "idle" });
    await useAuthStore.getState().bootstrap(undefined, async () => null);
  }

  it("reloads once per tab session when recovery terminates but IndexedDB stays locked (no reload loop)", async () => {
    localStorage.setItem(LAST_AUTH_UID_KEY, USER_A.id);
    fixture.clearPersistentFirestoreCache.mockResolvedValue({
      cleared: false,
      terminated: true,
    });

    await bootGuest();
    expect(reloadSpy).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(LAST_AUTH_UID_KEY)).toBe(USER_A.id);

    // Simulate a fresh JS context in the SAME tab (module latch resets; the
    // sessionStorage loop-guard persists): no second reload loop.
    __resetFirestoreCacheReloadGuardForTests();
    await bootGuest();
    expect(reloadSpy).toHaveBeenCalledTimes(1);
    expect(fixture.clearPersistentFirestoreCache).toHaveBeenCalledTimes(2);
    expect(localStorage.getItem(LAST_AUTH_UID_KEY)).toBe(USER_A.id);

    // Once IndexedDB becomes clearable (other tab closed), recovery clears the
    // marker and reloads cleanly.
    __resetFirestoreCacheReloadGuardForTests();
    fixture.clearPersistentFirestoreCache.mockResolvedValueOnce({
      cleared: true,
      terminated: true,
    });
    await bootGuest();
    expect(localStorage.getItem(LAST_AUTH_UID_KEY)).toBeNull();
  });

  it("retries on a later boot without extra reloads when termination itself failed", async () => {
    localStorage.setItem(LAST_AUTH_UID_KEY, USER_A.id);
    fixture.clearPersistentFirestoreCache.mockResolvedValue({
      cleared: false,
      terminated: false,
    });

    await bootGuest();
    expect(reloadSpy).not.toHaveBeenCalled();
    expect(localStorage.getItem(LAST_AUTH_UID_KEY)).toBe(USER_A.id);
  });
});
