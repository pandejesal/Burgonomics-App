/** @vitest-environment jsdom */
/**
 * Lifecycle regressions in mobileBootstrap:
 *  1. `keyboardWillShow` / `keyboardWillHide` listeners must be tracked so
 *     `disposeNativePlatform` removes them (and late-resolving handles after
 *     teardown remove themselves immediately).
 *  2. A `pagehide`/`pageshow` bfcache cycle (or explicit re-bootstrap after
 *     pagehide) must never leave the Android backButton listener permanently
 *     detached behind a one-way `disposed` latch, and must not stack duplicate
 *     listeners.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const keyboardModule = vi.hoisted(() => ({
  addListener: vi.fn(),
}));

const appModule = vi.hoisted(() => ({
  addListener: vi.fn(),
  minimizeApp: vi.fn(async () => undefined),
  exitApp: vi.fn(async () => undefined),
}));

const splashModule = vi.hoisted(() => ({
  hide: vi.fn(async () => undefined),
}));

const statusBarModule = vi.hoisted(() => ({
  setStyle: vi.fn(async () => undefined),
  setBackgroundColor: vi.fn(async () => undefined),
}));

const systemBarsModule = vi.hoisted(() => ({
  setStyle: vi.fn(async () => undefined),
  show: vi.fn(async () => undefined),
  hide: vi.fn(async () => undefined),
}));

const pushModule = vi.hoisted(() => ({
  initPushNotifications: vi.fn(async () => undefined),
}));

vi.mock("@capacitor/splash-screen", () => ({ SplashScreen: { hide: splashModule.hide } }));
vi.mock("@capacitor/status-bar", () => ({
  StatusBar: {
    setStyle: statusBarModule.setStyle,
    setBackgroundColor: statusBarModule.setBackgroundColor,
  },
  Style: { Dark: "DARK", Light: "LIGHT", Default: "DEFAULT" },
}));
vi.mock("@capacitor/core", () => ({
  SystemBars: {
    setStyle: systemBarsModule.setStyle,
    show: systemBarsModule.show,
    hide: systemBarsModule.hide,
  },
  SystemBarsStyle: { Dark: "DARK", Light: "LIGHT", Default: "DEFAULT" },
}));
vi.mock("@capacitor/keyboard", () => ({ Keyboard: keyboardModule }));
vi.mock("@capacitor/app", () => ({ App: appModule }));
vi.mock("./pushNotifications", () => pushModule);
vi.mock("@/shared/components/feedback/AppToaster", () => ({ toast: vi.fn() }));

interface Mod {
  bootstrapNativePlatform: () => Promise<void>;
  disposeNativePlatform: () => void;
}

let mod: Mod | null = null;

const flush = async (ms = 20): Promise<void> => {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
};

function transitionEvent(type: "pagehide" | "pageshow", persisted: boolean): Event {
  const event = new Event(type);
  Object.defineProperty(event, "persisted", { value: persisted });
  return event;
}

/** Tracks live plugin listeners by callback identity so removals are exact. */
function makeListenerRegistry() {
  const activeByEvent = new Map<string, Set<(...args: unknown[]) => void>>();
  const addListener = vi.fn((event: string, cb: (...args: unknown[]) => void) => {
    let set = activeByEvent.get(event);
    if (!set) {
      set = new Set();
      activeByEvent.set(event, set);
    }
    set.add(cb);
    return Promise.resolve({
      remove: vi.fn(() => {
        set.delete(cb);
      }),
    });
  });
  return {
    addListener,
    activeCount: (event: string) => activeByEvent.get(event)?.size ?? 0,
    activeCallbacks: (event: string) => Array.from(activeByEvent.get(event) ?? []),
  };
}

let registry: ReturnType<typeof makeListenerRegistry>;
let keyboardHandles: Array<{ event: string; remove: ReturnType<typeof vi.fn> }>;

beforeEach(() => {
  vi.resetModules();
  Object.defineProperty(window, "Capacitor", {
    configurable: true,
    writable: true,
    value: { getPlatform: () => "android", isNativePlatform: () => true },
  });
  registry = makeListenerRegistry();
  appModule.addListener.mockImplementation(registry.addListener);
  keyboardHandles = [];
  keyboardModule.addListener.mockReset();
  keyboardModule.addListener.mockImplementation((event: string) => {
    const handle = { event, remove: vi.fn() };
    keyboardHandles.push(handle);
    return Promise.resolve({ remove: handle.remove });
  });
});

afterEach(async () => {
  const current = mod;
  mod = null;
  current?.disposeNativePlatform();
  document.documentElement.classList.remove("kb-open");
  await flush(10);
});

describe("disposeNativePlatform — keyboard listener cleanup", () => {
  it("removes both keyboardWillShow and keyboardWillHide handles on teardown", async () => {
    mod = await import("./mobileBootstrap");
    await mod.bootstrapNativePlatform();
    await flush();

    expect(keyboardHandles.map((h) => h.event).sort()).toEqual([
      "keyboardWillHide",
      "keyboardWillShow",
    ]);
    for (const handle of keyboardHandles) expect(handle.remove).not.toHaveBeenCalled();

    mod.disposeNativePlatform();
    for (const handle of keyboardHandles) expect(handle.remove).toHaveBeenCalledTimes(1);
  });

  it("removes keyboard handles immediately when their promise resolves AFTER teardown", async () => {
    const pending: Array<(value: { remove: ReturnType<typeof vi.fn> }) => void> = [];
    keyboardModule.addListener.mockImplementation(
      () =>
        new Promise<{ remove: ReturnType<typeof vi.fn> }>((resolve) => {
          pending.push(resolve);
        }),
    );

    mod = await import("./mobileBootstrap");
    await mod.bootstrapNativePlatform();
    expect(pending).toHaveLength(2);

    mod.disposeNativePlatform();
    const removes = [vi.fn(), vi.fn()];
    pending[0]({ remove: removes[0] });
    pending[1]({ remove: removes[1] });
    await flush();

    expect(removes[0]).toHaveBeenCalledTimes(1);
    expect(removes[1]).toHaveBeenCalledTimes(1);
  });
});

describe("bootstrapNativePlatform — bfcache pagehide/pageshow and re-bootstrap", () => {
  it("keeps backButton active across bfcache pagehide/pageshow (persisted: true)", async () => {
    mod = await import("./mobileBootstrap");
    await mod.bootstrapNativePlatform();
    await flush();

    expect(registry.activeCount("backButton")).toBe(1);

    window.dispatchEvent(transitionEvent("pagehide", true));
    window.dispatchEvent(transitionEvent("pageshow", true));
    await flush();

    expect(registry.activeCount("backButton")).toBe(1);

    // Explicit re-bootstrap after restore also works and never stacks listeners.
    await mod.bootstrapNativePlatform();
    await flush();
    expect(registry.activeCount("backButton")).toBe(1);
  });

  it("re-registers backButton on pageshow after a pagehide teardown, and resets the disposed latch on re-bootstrap", async () => {
    mod = await import("./mobileBootstrap");
    await mod.bootstrapNativePlatform();
    await flush();
    expect(registry.activeCount("backButton")).toBe(1);

    // pagehide tears down the listeners; pageshow must bring them back.
    window.dispatchEvent(transitionEvent("pagehide", false));
    await flush();
    expect(registry.activeCount("backButton")).toBe(0);

    window.dispatchEvent(transitionEvent("pageshow", true));
    await flush();
    expect(registry.activeCount("backButton")).toBe(1);
    expect(registry.activeCount("appUrlOpen")).toBe(1);
    expect(registry.activeCount("appStateChange")).toBe(1);

    // And an explicit re-bootstrap after a pagehide never hits `if (disposed) dispose()`.
    window.dispatchEvent(transitionEvent("pagehide", true));
    await mod.bootstrapNativePlatform();
    await flush();
    expect(registry.activeCount("backButton")).toBe(1);

    // Prove the registered listener is genuinely live: an open dialog gets
    // closed instead of popping router history.
    document.body.innerHTML = '<div role="dialog" data-state="open"></div>';
    const keydown = vi.fn();
    document.addEventListener("keydown", keydown);
    try {
      const liveListeners = registry.activeCallbacks("backButton");
      expect(liveListeners).toHaveLength(1);
      for (const listener of liveListeners)
        (listener as (e: { canGoBack: boolean }) => void)({ canGoBack: false });
      expect(keydown).toHaveBeenCalledTimes(1);
    } finally {
      document.removeEventListener("keydown", keydown);
    }
  });

  it("ordinary double bootstrap does not stack backButton or keyboard listeners", async () => {
    mod = await import("./mobileBootstrap");
    await mod.bootstrapNativePlatform();
    await mod.bootstrapNativePlatform();
    await flush();

    expect(registry.activeCount("backButton")).toBe(1);
    expect(registry.activeCount("appUrlOpen")).toBe(1);
    expect(registry.activeCount("appStateChange")).toBe(1);
    expect(keyboardHandles.length).toBeGreaterThanOrEqual(2);
  });
});
