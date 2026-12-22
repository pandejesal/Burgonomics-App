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
export function cacheCoords(coords: Coords, uid: string | null | undefined = undefined): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      uid === undefined ? coordsStorageKey() : coordsStorageKey(uid),
      JSON.stringify(coords),
    );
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

interface ScopedLocationState extends InitialLocationState {
  /** Auth uid whose scope produced this state. */
  uid: string | null;
}

/**
 * Read the cached coordinates once at mount for ONE identity scope.
 *
 * A cached value is NEVER permission: it only hydrates coordinates while
 * the status stays "idle" until a real OS/browser grant resolves.
 * A corrupt (unparseable or wrong-shaped) payload is purged and reported
 * as "denied" with null coords so it can never poison the hook.
 */
function readInitialLocationState(uid: string | null = currentScopedUid()): InitialLocationState {
  const idle: InitialLocationState = { status: "idle", coords: null, error: null };
  if (typeof window === "undefined") return idle;
  const resolvedKey = coordsStorageKey(uid);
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
export function readCachedCoords(uid: string | null = currentScopedUid()): Coords | null {
  if (typeof window === "undefined") return null;
  const resolvedKey = coordsStorageKey(uid);
  // eslint-disable-next-line no-useless-assignment -- initial value is a fallback only
  let saved: string | null = null;
  try {
    saved = window.localStorage.getItem(resolvedKey);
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
          window.localStorage.removeItem(resolvedKey);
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

function initialLocationFor(uid: string | null): ScopedLocationState {
  return { uid, ...readInitialLocationState(uid) };
}

export function useLocationPermission() {
  // One-shot initial read for the CURRENT identity scope: cached coords
  // hydrate position but never imply permission; a corrupt payload surfaces
  // denied + null. State is stamped with the uid/scope that produced it so a
  // previous account's/guest's coords can never be returned after a switch.
  const [state, setState] = useState<ScopedLocationState>(() =>
    initialLocationFor(currentScopedUid()),
  );
  const stateUidRef = useRef<string | null>(state.uid);
  const [isLoading, setIsLoading] = useState(false);

  const activeUid = currentScopedUid();
  const matched = state.uid === activeUid;
  const status: PermissionStatus = matched ? state.status : "idle";
  const coords: Coords | null = matched ? state.coords : null;
  const error: string | null = matched ? state.error : null;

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

  // Identity changes reset status/coords/error and re-read ONLY the new
  // scope's cache. The effect below also restarts/clears the watcher because
  // its uid dependency changes. The synchronous `matched` guard above closes
  // the one-render window where state still belongs to the old identity.
  useEffect(() => {
    return onAuthUidChange((nextUid) => {
      const normalized = nextUid ?? null;
      if (stateUidRef.current === normalized) return;
      stateUidRef.current = normalized;
      lastWatchWarnAt.current = 0;
      setIsLoading(false);
      setState(initialLocationFor(normalized));
    });
  }, []);

  useEffect(() => {
    let watchId: string | number | null = null;
    let isCancelled = false;
    const watchUid = state.uid;

    if (status === "granted" && coords && matched) {
      const stillSameIdentity = () =>
        !isCancelled && stateUidRef.current === watchUid && currentScopedUid() === watchUid;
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
                if (!stillSameIdentity()) return;
                if (err) {
                  // Native watch errors were previously swallowed: surface
                  // them (sampled) instead of silently keeping stale coords.
                  const message =
                    (err as { message?: string })?.message || "Location watch failed.";
                  setState((prev) => (prev.uid === watchUid ? { ...prev, error: message } : prev));
                  noteWatchError((err as { code?: unknown })?.code, message);
                  return;
                }
                if (position) {
                  const newCoords = {
                    lat: position.coords.latitude,
                    lng: position.coords.longitude,
                    savedAt: Date.now(),
                  };
                  setState((prev) =>
                    prev.uid === watchUid ? { ...prev, coords: newCoords } : prev,
                  );
                  cacheCoords(newCoords, watchUid);
                }
              },
            );
            // The effect may have unmounted (or identity changed) while the
            // import/watch promise was in flight; cleanup could not clear an
            // id it had not seen yet.
            if (isCancelled || currentScopedUid() !== watchUid) {
              void Geolocation.clearWatch({ id: String(createdId) });
              return;
            }
            watchId = createdId;
          } else if (navigator.geolocation) {
            const createdId = navigator.geolocation.watchPosition(
              (position) => {
                if (!stillSameIdentity()) return;
                const newCoords = {
                  lat: position.coords.latitude,
                  lng: position.coords.longitude,
                  savedAt: Date.now(),
                };
                setState((prev) => (prev.uid === watchUid ? { ...prev, coords: newCoords } : prev));
                cacheCoords(newCoords, watchUid);
              },
              (err) => {
                if (!stillSameIdentity()) return;
                setState((prev) =>
                  prev.uid === watchUid
                    ? { ...prev, error: err?.message || "Location watch failed." }
                    : prev,
                );
                noteWatchError(err?.code, err?.message);
              },
              {
                enableHighAccuracy: true,
                timeout: 10000,
                maximumAge: 5000,
              },
            );
            if (isCancelled || currentScopedUid() !== watchUid) {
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
  }, [state.uid, status, matched]);

  const request = useCallback(async (): Promise<{
    status: PermissionStatus;
    coords?: Coords;
    error?: string;
  }> => {
    const requestUid = currentScopedUid();
    setState((prev) =>
      prev.uid === requestUid ? { ...prev, status: "prompting", error: null } : prev,
    );
    setIsLoading(true);

    // Try real GPS first
    const result = isNative() ? await requestNative() : await requestBrowser();

    // Identity switched while the OS/browser prompt was open: discard every
    // state/cache write so old coords never land in the new account's scope.
    if (currentScopedUid() !== requestUid || stateUidRef.current !== requestUid) {
      return result;
    }

    setIsLoading(false);
    if (result.status === "granted" && result.coords) {
      const stamped = { ...result.coords, savedAt: Date.now() };
      setState((prev) =>
        prev.uid === requestUid
          ? { ...prev, status: result.status, coords: stamped, error: null }
          : prev,
      );
      cacheCoords(stamped, requestUid);
    } else {
      const message = result.error || "Unable to acquire location.";
      setState((prev) =>
        prev.uid === requestUid ? { ...prev, status: result.status, error: message } : prev,
      );
    }

    return result;
  }, []);

  return { status, coords, error, isLoading, request };
}
