// @vitest-environment jsdom
/**
 * `useCartPersistHydrated` tracks `useCartStore.persist.hasHydrated()` and
 * `onFinishHydration`, including:
 *  - cold store with `skipHydration: true` (`hasHydrated()` false until
 *    `rehydrate()` completes, even when storage is empty);
 *  - already-hydrated store on later mount;
 *  - race between initial render and effect subscription;
 *  - non-persist `useCartStore` test doubles (no `.persist` namespace).
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readPersistHydrated, useCartPersistHydrated } from "./useCartPersistHydrated";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const harness = vi.hoisted(() => ({
  hasPersist: true,
  hasHydratedImpl: (): boolean => false,
  listeners: new Set<() => void>(),
}));

vi.mock("../state/cartStore", () => {
  const base = (select?: (s: unknown) => unknown) => select?.({});
  Object.defineProperty(base, "persist", {
    get: () =>
      harness.hasPersist
        ? {
            hasHydrated: () => harness.hasHydratedImpl(),
            onFinishHydration: (cb: () => void) => {
              harness.listeners.add(cb);
              return () => {
                harness.listeners.delete(cb);
              };
            },
          }
        : undefined,
  });
  return { useCartStore: base };
});

function Probe({ onRender }: { onRender?: (value: boolean) => void }) {
  const value = useCartPersistHydrated();
  onRender?.(value);
  return <span data-testid="val">{value ? "yes" : "no"}</span>;
}

let container: HTMLDivElement;
let root: Root | null = null;

beforeEach(() => {
  harness.hasPersist = true;
  harness.hasHydratedImpl = () => false;
  harness.listeners.clear();
  container = document.createElement("div");
  document.body.append(container);
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  container.remove();
});

describe("readPersistHydrated", () => {
  it("treats a missing persist API or non-subscribable double as already hydrated", () => {
    expect(readPersistHydrated(undefined)).toBe(true);
    expect(readPersistHydrated({})).toBe(true);
    expect(readPersistHydrated({ hasHydrated: () => false })).toBe(true);
  });

  it("reads hasHydrated() when onFinishHydration is available", () => {
    const api = { hasHydrated: () => false, onFinishHydration: () => () => {} };
    expect(readPersistHydrated(api)).toBe(false);
    expect(readPersistHydrated({ ...api, hasHydrated: () => true })).toBe(true);
    expect(readPersistHydrated({ onFinishHydration: () => () => {} })).toBe(false);
  });
});

describe("useCartPersistHydrated", () => {
  it("returns false before rehydrate finishes and flips true on onFinishHydration, then unsubscribes", async () => {
    root = createRoot(container);
    await act(async () => root!.render(<Probe />));
    expect(container.textContent).toBe("no");
    expect(harness.listeners.size).toBe(1);

    harness.hasHydratedImpl = () => true;
    await act(async () => {
      harness.listeners.forEach((cb) => cb());
    });
    expect(container.textContent).toBe("yes");

    await act(async () => root!.unmount());
    root = null;
    expect(harness.listeners.size).toBe(0);
  });

  it("closes the race between initial render and effect subscription via hasHydrated() re-check", async () => {
    // First call (useState initializer) sees false; hydration completes before
    // the effect's re-check (no listener callback ever fires for it).
    let calls = 0;
    harness.hasHydratedImpl = () => {
      calls += 1;
      return calls > 1;
    };
    root = createRoot(container);
    await act(async () => root!.render(<Probe />));
    expect(container.textContent).toBe("yes");
  });

  it("is already true on the very first render when the store hydrated before mount", async () => {
    harness.hasHydratedImpl = () => true;
    const seen: boolean[] = [];
    root = createRoot(container);
    await act(async () => root!.render(<Probe onRender={(v) => seen.push(v)} />));
    expect(seen[0]).toBe(true);
    expect(container.textContent).toBe("yes");
  });

  it("treats a store double without `.persist` as hydrated (never hangs)", async () => {
    harness.hasPersist = false;
    root = createRoot(container);
    await act(async () => root!.render(<Probe />));
    expect(container.textContent).toBe("yes");
    expect(harness.listeners.size).toBe(0);
  });
});
