/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  acquireGatewayTabLock,
  gatewayTabLockKey,
  hasGatewayTabLockSupport,
} from "./gatewayTabLock";

type LockManagerDouble = {
  request: (
    key: string,
    options: { ifAvailable?: boolean },
    callback: (lock: unknown) => Promise<unknown>,
  ) => Promise<unknown>;
};

function installLocks(manager: LockManagerDouble | undefined) {
  Object.defineProperty(navigator, "locks", { configurable: true, value: manager });
}

afterEach(() => {
  delete (navigator as unknown as Record<string, unknown>).locks;
});

describe("gatewayTabLock", () => {
  it("grants a free lock and holds it until release", async () => {
    let callbackSettled = false;
    installLocks({
      request: async (key, _options, callback) => {
        await callback({ name: key });
        callbackSettled = true;
      },
    });

    const lock = await acquireGatewayTabLock("k");
    expect(lock).not.toBeNull();
    expect(callbackSettled).toBe(false);

    lock!.release();
    await vi.waitFor(() => expect(callbackSettled).toBe(true));
  });

  it("returns null on contention reported the spec way (callback gets null)", async () => {
    installLocks({ request: async (_key, _options, callback) => await callback(null) });
    expect(await acquireGatewayTabLock("k")).toBeNull();
  });

  it("returns null when the request resolves without granting", async () => {
    // Some doubles short-circuit without invoking the callback at all.
    installLocks({ request: async () => null });
    expect(await acquireGatewayTabLock("k")).toBeNull();
  });

  it("fails open when Web Locks are unavailable", async () => {
    installLocks(undefined);
    expect(hasGatewayTabLockSupport()).toBe(false);
    const lock = await acquireGatewayTabLock("k");
    expect(lock).not.toBeNull();
    lock!.release();
  });

  it("blocks a second tab on the same account even when its basket hash differs", async () => {
    const heldKeys = new Set<string>();
    installLocks({
      request: async (key, options, callback) => {
        if (options?.ifAvailable && heldKeys.has(key)) return callback(null);
        heldKeys.add(key);
        try {
          return await callback({ name: key });
        } finally {
          heldKeys.delete(key);
        }
      },
    });

    // Two tabs of ONE account at the same outlet. The cart store is not synced
    // across tabs, so a quantity edit gives each tab a different in-memory
    // basket hash; neither hash is part of the lock key any more.
    const tabABasketHash = "bh_quantity_1";
    const tabBBasketHash = "bh_quantity_2";
    expect(tabABasketHash).not.toBe(tabBBasketHash);

    const key = gatewayTabLockKey("u1", "store-A");
    const first = await acquireGatewayTabLock(key);
    expect(first).not.toBeNull();
    expect(await acquireGatewayTabLock(key)).toBeNull();

    first!.release();
    await vi.waitFor(() => expect(heldKeys.has(key)).toBe(false));
    const afterRelease = await acquireGatewayTabLock(key);
    expect(afterRelease).not.toBeNull();
    afterRelease!.release();
  });

  it("scopes the key per account and outlet, never per basket or gateway order", () => {
    expect(gatewayTabLockKey("u1", "store-A")).not.toBe(gatewayTabLockKey("u2", "store-A"));
    expect(gatewayTabLockKey("u1", "store-A")).not.toBe(gatewayTabLockKey("u1", "store-B"));
    expect(gatewayTabLockKey("u1", "store-A")).toBe(gatewayTabLockKey("u1", "store-A"));
    expect(gatewayTabLockKey(null, null)).toContain("anon");
  });
});
