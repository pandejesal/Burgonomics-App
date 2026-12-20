/** @vitest-environment jsdom */
/**
 * Regression (R1-F2): on native, `watchPosition` resolves asynchronously
 * (after the dynamic import). Unmounting while it is in flight used to leave
 * the late-created watch running forever because cleanup saw watchId === null.
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const native = vi.hoisted(() => ({
  checkPermissions: vi.fn(),
  requestPermissions: vi.fn(),
  getCurrentPosition: vi.fn(),
  watchPosition: vi.fn(),
  clearWatch: vi.fn(),
}));

vi.mock("@/shared/platform/platform", () => ({
  isNative: () => true,
  getPlatform: () => "android",
}));
vi.mock("@capacitor/geolocation", () => ({ Geolocation: native }));
// The hook registers an auth-uid listener at module load; keep it inert.
vi.mock("@/features/auth/utils/scopedPersistence", () => ({
  currentScopedUid: () => null,
  onAuthUidChange: () => () => {},
  scopedStorageKey: (base: string, uid: string | null) => (uid ? `${base}::${uid}` : base),
}));

import { useLocationPermission } from "./useLocationPermission";

type HookValue = ReturnType<typeof useLocationPermission>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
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
let mounted = false;

async function mountProbe() {
  mounted = true;
  await act(async () => root.render(<Probe />));
  await act(async () => {});
}

async function unmountProbe() {
  await act(async () => root.unmount());
  mounted = false;
}

function grantPosition(lat = 12.9, lng = 77.6) {
  native.checkPermissions.mockResolvedValue({ location: "granted" });
  native.getCurrentPosition.mockResolvedValue({ coords: { latitude: lat, longitude: lng } });
}

async function requestGranted() {
  await act(async () => {
    await latest!.request();
  });
  await act(async () => {});
}

beforeEach(() => {
  vi.clearAllMocks();
  native.watchPosition.mockReset();
  latest = null;
  native.clearWatch.mockResolvedValue(undefined);
  grantPosition();
  window.localStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  if (mounted) await act(async () => root.unmount());
  mounted = false;
  container.remove();
  vi.restoreAllMocks();
});

describe("useLocationPermission native watch lifecycle", () => {
  it("unmount before the native watchPosition resolves clears the late watch exactly once", async () => {
    const watch = deferred<string>();
    native.watchPosition.mockReturnValue(watch.promise);
    await mountProbe();
    await requestGranted();
    expect(native.watchPosition).toHaveBeenCalledTimes(1);

    await unmountProbe();
    expect(native.clearWatch).not.toHaveBeenCalled();

    watch.resolve("watch_late");
    await act(async () => {});
    await act(async () => {});

    expect(native.clearWatch).toHaveBeenCalledTimes(1);
    expect(native.clearWatch).toHaveBeenCalledWith({ id: "watch_late" });
  });

  it("normal unmount clears once; a remount keeps exactly one live watch", async () => {
    const firstWatch = deferred<string>();
    const secondWatch = deferred<string>();
    native.watchPosition
      .mockReturnValueOnce(firstWatch.promise)
      .mockReturnValueOnce(secondWatch.promise);

    await mountProbe();
    await requestGranted();
    firstWatch.resolve("watch_1");
    await act(async () => {});
    expect(native.clearWatch).not.toHaveBeenCalled();

    await unmountProbe();
    await act(async () => {});
    expect(native.clearWatch).toHaveBeenCalledTimes(1);
    expect(native.clearWatch).toHaveBeenCalledWith({ id: "watch_1" });

    // Remount: a fresh root/effect starts the next watch; the first stays
    // cleared exactly once (no double-clear, no leaked live watcher).
    container.remove();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await mountProbe();
    await requestGranted();
    secondWatch.resolve("watch_2");
    await act(async () => {});
    expect(native.watchPosition).toHaveBeenCalledTimes(2);
    expect(native.clearWatch).toHaveBeenCalledTimes(1);

    await unmountProbe();
    await act(async () => {});
    expect(native.clearWatch).toHaveBeenCalledTimes(2);
    expect(native.clearWatch).toHaveBeenLastCalledWith({ id: "watch_2" });
  });
});
