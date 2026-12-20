import { useCallback, useState, useEffect, useRef } from "react";

import { isNative } from "@/shared/platform/platform";
import { logger } from "@/core/logging/logger";
import {
  currentScopedUid,
  onAuthUidChange,
  scopedStorageKey,
} from "@/features/auth/utils/scopedPersistence";

/**
 * Location-permission hook.
 *
 * On native (Capacitor Android/iOS) uses `@capacitor/geolocation` for a real
 * OS permission prompt and coordinates. On web, falls back to the browser
 * Geolocation API.
 */

export type PermissionStatus =
  "idle" | "prompting" | "granted" | "denied" | "blocked" | "unavailable";

export interface Coords {
  lat: number;
  lng: number;
  /** Epoch ms when this fix was cached. Absent on legacy rows (see TTL note). */
  savedAt?: number;
}

/**
 * Cached-fix TTL: a GPS fix older than this is dropped on read instead of
 * being presented as the customer's current location indefinitely. Legacy
 * rows written before `savedAt` existed carry no timestamp and are kept
 * (they expire as soon as a fresh fix rewrites the row with one).
 */
export const COORDS_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

async function requestNative(): Promise<{
  status: PermissionStatus;
  coords?: Coords;
  error?: string;
}> {
  try {
    const { Geolocation } = await import("@capacitor/geolocation");
    let perm = await Geolocation.checkPermissions();

    if (perm.location !== "granted") {
      perm = await Geolocation.requestPermissions({ permissions: ["location"] });
    }

    if (perm.location === "denied") {
      return { status: "blocked", error: "Location permission blocked in system settings." };
    }

    if (perm.location !== "granted") {
      return { status: "denied", error: "Location permission was denied." };
    }

    // In production, real GPS is used with high accuracy.
    const pos = await Geolocation.getCurrentPosition({
      enableHighAccuracy: true,
      timeout: 10000,
      maximumAge: 0,
    });

    return {
      status: "granted",
      coords: { lat: pos.coords.latitude, lng: pos.coords.longitude },
    };
  } catch (err: unknown) {
    logger.error("location.native_error", err, {
      message: (err as { message?: string } | null)?.message,
    });
    const errorObj = err as { message?: string; code?: string } | null;
    // Determine if it was a timeout / GPS disabled
    if (errorObj?.message?.includes("Location services") || errorObj?.code === "3") {
      return { status: "unavailable", error: "GPS is disabled or location signal is unavailable." };
    }
    return { status: "unavailable", error: errorObj?.message || "Location request failed." };
  }
}

async function requestBrowser(): Promise<{
  status: PermissionStatus;
  coords?: Coords;
  error?: string;
}> {
  if (typeof navigator === "undefined" || !navigator.geolocation) {
    return { status: "unavailable", error: "Geolocation is not supported by this browser." };
  }

  return new Promise((resolve) => {
    navigator.geolocation.getCurrentPosition(
      (pos) =>
        resolve({
          status: "granted",
          coords: { lat: pos.coords.latitude, lng: pos.coords.longitude },
        }),
      (err) => {
        console.warn("Browser Geolocation error code:", err.code);
        if (err.code === err.PERMISSION_DENIED) {
          resolve({ status: "blocked", error: "Location permission blocked by browser settings." });
        } else if (err.code === err.POSITION_UNAVAILABLE) {
          resolve({
            status: "unavailable",
            error: "GPS / location services are disabled on your device.",
          });
        } else if (err.code === err.TIMEOUT) {
          resolve({ status: "unavailable", error: "Location search timed out. Please try again." });
        } else {
          resolve({ status: "unavailable", error: "Location signal unavailable." });
        }
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 },
    );
  });
}

export const COORDS_CACHE_BASE_KEY = "burg.cached_coords";

/**
 * Resolves the coords cache key for `uid` (current session by default).
 *
 * Signed-in sessions read/write `burg.cached_coords::<uid>` so precise
 * location never leaks across accounts on a shared device. Anonymous
 * (pre-login) grants use the bare base key — there is no uid to scope to —
 * and the login/logout boundary below purges it, so guest coords never leak
 * into (or out of) an account.
 */
export function coordsStorageKey(uid?: string | null): string {
  return scopedStorageKey(COORDS_CACHE_BASE_KEY, uid === undefined ? currentScopedUid() : uid);
}

/**
 * Best-effort write of the last GPS fix. Storage can be blocked (private mode,
 * third-party iframe) or full (quota), and localStorage then THROWS from
 * setItem. The cache is an optimisation only — the caller has already put the
 * fix in memory — so a failed write must never break a watch callback or turn
 * a granted permission request into a rejection.
 */
export function cacheCoords(coords: Coords): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(coordsStorageKey(), JSON.stringify(coords));
  } catch {
    // Storage blocked or full: keep the in-memory coordinates.
  }
}

/**
 * Drops the anonymous (pre-login) coords row. Called on every identity
 * boundary — login, logout and account switch — so precise guest location
 * never survives into an account, out of one, or onto the next device user.
 * Scoped (`::uid`) rows are untouched: ordinary logout keeps them for the
 * returning customer, and only an erasure logout purges them (see
 * `USER_SCOPED_CACHE_KEYS`).
 */
export function clearAnonymousCoordsCache(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(COORDS_CACHE_BASE_KEY);
  } catch {
    // ignore storage errors
  }
}

let lastCoordsUid: string | null | undefined;
onAuthUidChange((nextUid) => {
  const current = nextUid ?? null;
  // A real identity transition always drops the anonymous row. The first
  // observation of an already-signed-in session does too: the module loaded
  // after login, so any bare row predates the account and is stale. A first
  // observation of a guest session clears nothing — that row is live.
  if (lastCoordsUid === undefined ? current !== null : current !== lastCoordsUid) {
    clearAnonymousCoordsCache();
  }
  lastCoordsUid = current;
});

interface InitialLocationState {
  status: PermissionStatus;
  coords: Coords | null;
  error: string | null;
}

/**
 * Read the cached coordinates once at mount.
 *
 * A cached value is NEVER permission: it only hydrates coordinates while
 * the status stays "idle" until a real OS/browser grant resolves.
 * A corrupt (unparseable or wrong-shaped) payload is purged and reported
 * as "denied" with null coords so it can never poison the hook.
 */
function readInitialLocationState(): InitialLocationState {
  const idle: InitialLocationState = { status: "idle", coords: null, error: null };
  if (typeof window === "undefined") return idle;
  const resolvedKey = coordsStorageKey();
  let saved: string | null;
  try {
    saved = window.localStorage.getItem(resolvedKey);
  } catch {
    return idle;
  }
  if (!saved) return idle;
  try {
    const parsed: unknown = JSON.parse(saved);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      typeof (parsed as Coords).lat === "number" &&
      typeof (parsed as Coords).lng === "number" &&
      Number.isFinite((parsed as Coords).lat) &&
      Number.isFinite((parsed as Coords).lng)
    ) {
      const savedAt = (parsed as Coords).savedAt;
      // Stale fix (timestamped rows only): expire silently to "no cache"
      // rather than hydrating an old position as current.
      if (
        typeof savedAt === "number" &&
        Number.isFinite(savedAt) &&
        Date.now() - savedAt > COORDS_CACHE_TTL_MS
      ) {
        try {
          window.localStorage.removeItem(resolvedKey);
        } catch {
          // ignore storage errors
        }
        return idle;
      }
      return {
        status: "idle",
        coords: {
          lat: (parsed as Coords).lat,
          lng: (parsed as Coords).lng,
          ...(typeof savedAt === "number" && Number.isFinite(savedAt) ? { savedAt } : {}),
        },
        error: null,
      };
    }
  } catch {
    // Unparseable — fall through to purge below.
  }
  // Corrupt or wrong-shaped payload: clear that scope's key so the next
  // read starts clean, and surface denied + null (never "granted").
  try {
    window.localStorage.removeItem(resolvedKey);
  } catch {
    // ignore storage errors
  }
  return {
    status: "denied",
    coords: null,
    error: "Saved location was invalid and has been cleared.",
  };
}

/**
 * Read the last GPS fix from the local cache without touching permission
 * state. Lets non-React consumers (Zustand guards) apply the same
 * device/cached-geolocation tier the UI uses. `null` when absent/corrupt.
 */
export function readCachedCoords(): Coords | null {
  if (typeof window === "undefined") return null;
  // eslint-disable-next-line no-useless-assignment -- initial value is a fallback only
  let saved: string | null = null;
  try {
    saved = window.localStorage.getItem(coordsStorageKey());
  } catch {
    return null;
  }
  if (!saved) return null;
  try {
    const parsed: unknown = JSON.parse(saved);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      Number.isFinite((parsed as Coords).lat) &&
      Number.isFinite((parsed as Coords).lng)
    ) {
      const savedAt = (parsed as Coords).savedAt;
      if (
        typeof savedAt === "number" &&
        Number.isFinite(savedAt) &&
        Date.now() - savedAt > COORDS_CACHE_TTL_MS
      ) {
        try {
          window.localStorage.removeItem(coordsStorageKey());
        } catch {
          // ignore storage errors
        }
        return null;
      }
      return {
        lat: (parsed as Coords).lat,
        lng: (parsed as Coords).lng,
        ...(typeof savedAt === "number" && Number.isFinite(savedAt) ? { savedAt } : {}),
      };
    }
  } catch {
    // Unparseable cache — treat as "no position".
  }
  return null;
}

export function useLocationPermission() {
  // One-shot initial read: cached coords hydrate position but never imply
  // permission; a corrupt payload surfaces denied + null.
  const [initial] = useState<InitialLocationState>(readInitialLocationState);
  const [status, setStatus] = useState<PermissionStatus>(initial.status);
  const [coords, setCoords] = useState<Coords | null>(initial.coords);

  const [error, setError] = useState<string | null>(initial.error);
  const [isLoading, setIsLoading] = useState(false);

  // Background continuous watching when permission is granted.
  // Watch errors are sampled (max 1/min): an active denial/timeout loop
  // would otherwise spam the log on every fire. UI state stays real-time.
  const lastWatchWarnAt = useRef(0);
  const noteWatchError = (code: unknown, message: unknown) => {
    const now = Date.now();
    if (now - lastWatchWarnAt.current < 60_000) return;
    lastWatchWarnAt.current = now;
    logger.warn("location.watch_error", { code, message });
  };

  useEffect(() => {
    let watchId: string | number | null = null;
    let isCancelled = false;

    if (status === "granted" && coords) {
      const startWatching = async () => {
        try {
          if (isNative()) {
            const { Geolocation } = await import("@capacitor/geolocation");
            const createdId = await Geolocation.watchPosition(
              {
                enableHighAccuracy: true,
                timeout: 10000,
                maximumAge: 5000,
              },
              (position, err) => {
                if (isCancelled) return;
                if (err) {
                  // Native watch errors were previously swallowed: surface
                  // them (sampled) instead of silently keeping stale coords.
                  const message =
                    (err as { message?: string })?.message || "Location watch failed.";
                  setError(message);
                  noteWatchError((err as { code?: unknown })?.code, message);
                  return;
                }
                if (position) {
                  const newCoords = {
                    lat: position.coords.latitude,
                    lng: position.coords.longitude,
                    savedAt: Date.now(),
                  };
                  setCoords(newCoords);
                  cacheCoords(newCoords);
                }
              },
            );
            // The effect may have unmounted while the import/watch promise was
            // in flight; cleanup could not clear an id it had not seen yet.
            if (isCancelled) {
              void Geolocation.clearWatch({ id: String(createdId) });
              return;
            }
            watchId = createdId;
          } else if (navigator.geolocation) {
            const createdId = navigator.geolocation.watchPosition(
              (position) => {
                if (isCancelled) return;
                const newCoords = {
                  lat: position.coords.latitude,
                  lng: position.coords.longitude,
                  savedAt: Date.now(),
                };
                setCoords(newCoords);
                cacheCoords(newCoords);
              },
              (err) => {
                setError(err?.message || "Location watch failed.");
                noteWatchError(err?.code, err?.message);
              },
              {
                enableHighAccuracy: true,
                timeout: 10000,
                maximumAge: 5000,
              },
            );
            if (isCancelled) {
              navigator.geolocation.clearWatch(createdId);
              return;
            }
            watchId = createdId;
          }
        } catch (e: unknown) {
          logger.error("location.watcher_setup_failed", e, {
            message: e instanceof Error ? e.message : String(e),
          });
        }
      };
      void startWatching();
    }

    return () => {
      isCancelled = true;
      if (watchId !== null) {
        if (isNative()) {
          import("@capacitor/geolocation").then(({ Geolocation }) => {
            Geolocation.clearWatch({ id: String(watchId) });
          });
        } else {
          navigator.geolocation.clearWatch(Number(watchId));
        }
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status]);

  const request = useCallback(async (): Promise<{
    status: PermissionStatus;
    coords?: Coords;
    error?: string;
  }> => {
    setStatus("prompting");
    setIsLoading(true);
    setError(null);

    // Try real GPS first
    const result = isNative() ? await requestNative() : await requestBrowser();

    setIsLoading(false);
    setStatus(result.status);

    if (result.status === "granted" && result.coords) {
      const stamped = { ...result.coords, savedAt: Date.now() };
      setCoords(stamped);
      cacheCoords(stamped);
      setError(null);
    } else {
      setError(result.error || "Unable to acquire location.");
    }

    return result;
  }, []);

  return { status, coords, error, isLoading, request };
}
