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

  it("scopes the key per account and gateway order", () => {
    expect(gatewayTabLockKey("u1", "order_1")).not.toBe(gatewayTabLockKey("u2", "order_1"));
    expect(gatewayTabLockKey("u1", "order_1")).not.toBe(gatewayTabLockKey("u1", "order_2"));
  });
});
