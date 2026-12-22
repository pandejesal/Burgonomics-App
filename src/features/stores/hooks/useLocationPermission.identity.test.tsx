/** @vitest-environment jsdom */
/**
 * Identity-scoped location cache regression:
 * - guest cached coords hydrated before bootstrap must not survive into a
 *   signed-in session (status/coords/error reset and re-read only new scope);
 * - an active watcher is cleared on identity change and late old fixes never
 *   write into the new account's scope.
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/shared/platform/platform", () => ({
  isNative: () => false,
  getPlatform: () => "web",
}));

import { configureAuthUidSource } from "@/features/auth/utils/scopedPersistence";
import { COORDS_CACHE_BASE_KEY, useLocationPermission } from "./useLocationPermission";

let currentUid: string | null = null;
let emitAuth: (state: { user: { id?: string } | null }) => void = () => {};
const listeners: Array<(state: { user: { id?: string } | null }) => void> = [];

configureAuthUidSource({
  getUid: () => currentUid,
  subscribe: (listener) => {
    listeners.push(listener);
    emitAuth = (state) => {
      for (const registered of [...listeners]) registered(state);
    };
    return () => {
      const idx = listeners.indexOf(listener);
      if (idx >= 0) listeners.splice(idx, 1);
    };
  },
});

function signInAs(uid: string | null) {
  currentUid = uid;
  emitAuth({ user: uid ? { id: uid } : null });
}

type HookValue = ReturnType<typeof useLocationPermission>;

let latest: HookValue | null = null;
function Probe() {
  const value = useLocationPermission();
  React.useEffect(() => {
    latest = value;
  });
  return null;
}

function position(lat: number, lng: number): GeolocationPosition {
  return { coords: { latitude: lat, longitude: lng } } as GeolocationPosition;
}

let container: HTMLDivElement;
let root: Root;
let getCurrentPosition: ReturnType<typeof vi.fn>;
let watchPosition: ReturnType<typeof vi.fn>;
let clearWatch: ReturnType<typeof vi.fn>;

async function mountProbe() {
  await act(async () => root.render(<Probe />));
  await act(async () => {});
}

beforeEach(() => {
  currentUid = null;
  // Make sure any previous test's identity transition is delivered before
  // seeding storage for the guest scope.
  signInAs(null);
  latest = null;
  getCurrentPosition = vi.fn();
  watchPosition = vi.fn(() => 7);
  clearWatch = vi.fn();
  Object.defineProperty(navigator, "geolocation", {
    configurable: true,
    value: { getCurrentPosition, watchPosition, clearWatch },
  });
  window.localStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe("useLocationPermission identity scoping", () => {
  it("drops guest cached coords on sign-in and re-reads only the signed-in scope", async () => {
    window.localStorage.setItem(
      COORDS_CACHE_BASE_KEY,
      JSON.stringify({ lat: 12.9, lng: 77.6, savedAt: Date.now() }),
    );
    window.localStorage.setItem(
      `${COORDS_CACHE_BASE_KEY}::uid_a`,
      JSON.stringify({ lat: 19.07, lng: 72.87, savedAt: Date.now() }),
    );
    await mountProbe();
    expect(latest!.coords).toMatchObject({ lat: 12.9, lng: 77.6 });

    await act(async () => {
      signInAs("uid_a");
    });

    expect(latest!.status).toBe("idle");
    expect(latest!.coords).toMatchObject({ lat: 19.07, lng: 72.87 });
    expect(latest!.error).toBeNull();
    // Anonymous guest cache row is purged on the login boundary.
    expect(window.localStorage.getItem(COORDS_CACHE_BASE_KEY)).toBeNull();
  });

  it("returns no guest coords for a signed-in account with no own cache row", async () => {
    window.localStorage.setItem(
      COORDS_CACHE_BASE_KEY,
      JSON.stringify({ lat: 12.9, lng: 77.6, savedAt: Date.now() }),
    );
    await mountProbe();
    expect(latest!.coords).not.toBeNull();

    await act(async () => {
      signInAs("uid_b");
    });

    expect(latest!.status).toBe("idle");
    expect(latest!.coords).toBeNull();
    expect(latest!.error).toBeNull();
    expect(window.localStorage.getItem(COORDS_CACHE_BASE_KEY)).toBeNull();
  });

  it("clears an active watcher on identity switch and ignores late old fixes", async () => {
    getCurrentPosition.mockImplementation((success: PositionCallback) =>
      success(position(12.9, 77.6)),
    );
    let watchSuccess: PositionCallback | null = null;
    watchPosition.mockImplementation((success: PositionCallback) => {
      watchSuccess = success;
      return 7;
    });
    await mountProbe();
    await act(async () => {
      await latest!.request();
    });
    await act(async () => {});
    expect(latest!.status).toBe("granted");
    expect(watchPosition).toHaveBeenCalledTimes(1);

    await act(async () => {
      signInAs("uid_c");
    });
    await act(async () => {});

    expect(clearWatch).toHaveBeenCalledWith(7);
    expect(latest!.status).toBe("idle");
    expect(latest!.coords).toBeNull();

    // A late callback from the old watcher must not update state or write
    // guest coords into uid_c's storage scope.
    await act(async () => {
      watchSuccess?.(position(1.1, 2.2));
    });
    expect(latest!.coords).toBeNull();
    expect(window.localStorage.getItem(`${COORDS_CACHE_BASE_KEY}::uid_c`)).toBeNull();
  });
});
