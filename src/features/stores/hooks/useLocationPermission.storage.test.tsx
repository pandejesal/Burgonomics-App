/** @vitest-environment jsdom */
/**
 * W20-R1 F03: the GPS cache writes were the only unguarded storage access in
 * useLocationPermission. Blocked/quota storage makes localStorage.setItem
 * THROW: inside a watch callback that aborts every fix, and inside request()
 * it rejected the promise after the state had already been set to granted.
 *
 * The cache is best effort: a failed write must leave the in-memory fix in
 * place and never break the watch or the permission request.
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
// The hook registers an auth-uid listener at module load; this suite is about
// storage failure, so keep the identity boundary inert and hermetic.
vi.mock("@/features/auth/utils/scopedPersistence", () => ({
  currentScopedUid: () => null,
  onAuthUidChange: () => () => {},
  scopedStorageKey: (base: string, uid: string | null) => (uid ? `${base}::${uid}` : base),
}));

import { useLocationPermission } from "./useLocationPermission";

type HookValue = ReturnType<typeof useLocationPermission>;

function position(lat: number, lng: number): GeolocationPosition {
  return { coords: { latitude: lat, longitude: lng } } as GeolocationPosition;
}

let latest: HookValue | null = null;
function Probe() {
  const value = useLocationPermission();
  React.useEffect(() => {
    latest = value;
  });
  return null;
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

const blockedStorage = () =>
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
  });

describe("useLocationPermission storage failures are best effort", () => {
  it("request resolves granted with coords when the cache write throws", async () => {
    const setItem = blockedStorage();
    getCurrentPosition.mockImplementation((success: PositionCallback) =>
      success(position(12.9, 77.6)),
    );
    await mountProbe();

    const result = await act(async () => latest!.request());

    expect(result).toMatchObject({ status: "granted", coords: { lat: 12.9, lng: 77.6 } });
    expect(latest!.status).toBe("granted");
    expect(latest!.coords).toMatchObject({ lat: 12.9, lng: 77.6 });
    expect(latest!.error).toBeNull();
    expect(setItem).toHaveBeenCalled();
  });

  it("the watch callback keeps the in-memory fix when the cache write throws", async () => {
    blockedStorage();
    getCurrentPosition.mockImplementation((success: PositionCallback) =>
      success(position(12.9, 77.6)),
    );
    const watchSuccess: PositionCallback[] = [];
    watchPosition.mockImplementation((success: PositionCallback) => {
      watchSuccess.push(success);
      return 7;
    });
    await mountProbe();
    await act(async () => {
      await latest!.request();
    });
    await act(async () => {});
    expect(watchSuccess).toHaveLength(1);

    // The throwing setItem must not escape the callback.
    await act(async () => watchSuccess[0](position(13.1, 77.7)));

    expect(latest!.coords).toMatchObject({ lat: 13.1, lng: 77.7 });
  });
});
