/** @vitest-environment jsdom */
/**
 * PII lane — GPS cache scoping and erasure.
 *
 * Pre-fix: `burg.cached_coords` (precise lat/lng) was written under one
 * global key, read back for any account, and never purged — it survived
 * logout and account deletion.
 *
 * Post-fix contract:
 * - signed-in writes/reads resolve to `burg.cached_coords::<uid>`;
 * - anonymous (pre-login) grants use the bare base key, which the login
 *   boundary purges so guest coords never leak into an account;
 * - the base key is listed in `USER_SCOPED_CACHE_KEYS`, so an erasure logout
 *   (`logout({ purgeLocalCaches: true })`) leaves no key containing
 *   `cached_coords` behind.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  logout: vi.fn(),
  unlink: vi.fn(),
  link: vi.fn(),
  clearCache: vi.fn(),
}));

vi.mock("@/features/auth/repositories/AuthRepository", () => ({
  authRepository: { logout: fixture.logout },
}));
vi.mock("@/features/notifications/services/notificationsService", () => ({
  notificationsService: {
    unlinkUserFromDeviceToken: fixture.unlink,
    linkUserToDeviceToken: fixture.link,
  },
}));
vi.mock("@/features/profile/repositories/ProfileRepository", () => ({
  profileRepository: { clearCache: fixture.clearCache, refresh: vi.fn() },
}));
vi.mock("@/core/storage/secureStorage", () => ({
  secureStorage: {
    get: vi.fn(async () => null),
    set: vi.fn(async () => {}),
    remove: vi.fn(async () => {}),
  },
  SECURE_KEYS: { ACCESS_TOKEN: "access", REFRESH_TOKEN: "refresh", USER: "user" },
}));

import { useAuthStore } from "@/features/auth/state/authStore";
import {
  purgeScopedLocalCaches,
  USER_SCOPED_CACHE_KEYS,
} from "@/features/auth/utils/scopedPersistence";

const COORDS_BASE = "burg.cached_coords";
const UID = "uid_coords_erasure";

const signedIn = (id: string) =>
  useAuthStore.setState({
    status: "authenticated",
    user: { id, phone: "+919825012345", name: "Test" },
    accessToken: `access_${id}`,
    refreshToken: `refresh_${id}`,
  });

const asGuest = () =>
  useAuthStore.setState({
    status: "guest",
    user: null,
    accessToken: null,
    refreshToken: null,
    isBootstrapped: true,
  });

const coordsKeys = (): string[] => {
  const found: string[] = [];
  for (let index = 0; index < window.localStorage.length; index += 1) {
    const key = window.localStorage.key(index);
    if (key && key.includes("cached_coords")) found.push(key);
  }
  return found;
};

beforeEach(() => {
  vi.clearAllMocks();
  fixture.logout.mockResolvedValue({ success: true, data: null });
  fixture.unlink.mockResolvedValue({ success: true, data: null });
  asGuest();
  window.localStorage.clear();
});

describe("GPS cache PII erasure", () => {
  it("lists the coords base key for purge", () => {
    expect(USER_SCOPED_CACHE_KEYS).toContain(COORDS_BASE);
  });

  it("purges anonymous coords on the login boundary", async () => {
    // Import late so the module's uid listener observes this transition.
    await import("@/features/stores/hooks/useLocationPermission");
    window.localStorage.setItem(COORDS_BASE, JSON.stringify({ lat: 12.9, lng: 77.6 }));

    signedIn(UID);

    expect(window.localStorage.getItem(COORDS_BASE)).toBeNull();
  });

  it("leaves no cached_coords key after an erasure logout", async () => {
    await import("@/features/stores/hooks/useLocationPermission");
    signedIn(UID);
    // Coords written while signed in (scoped) plus a stale anonymous row.
    window.localStorage.setItem(`${COORDS_BASE}::${UID}`, JSON.stringify({ lat: 12.9, lng: 77.6 }));
    window.localStorage.setItem(COORDS_BASE, JSON.stringify({ lat: 12.9, lng: 77.6 }));
    // A second account's scope on the same device must be untouched.
    window.localStorage.setItem(
      `${COORDS_BASE}::uid_other`,
      JSON.stringify({ lat: 13.0, lng: 77.7 }),
    );

    await useAuthStore.getState().logout({ purgeLocalCaches: true });

    expect(coordsKeys().sort()).toEqual([`${COORDS_BASE}::uid_other`]);
    expect(purgeScopedLocalCaches(UID)).toEqual([]);
    expect(window.localStorage.getItem(`${COORDS_BASE}::uid_other`)).not.toBeNull();
  });
});
