/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  acquirePaymentVerifyClaim,
  hasPaymentVerifyClaimLockSupport,
  paymentVerifyClaimKey,
} from "./paymentVerifyClaim";

type LockManagerDouble = {
  request: (
    key: string,
    options: { ifAvailable?: boolean },
    callback: (lock: unknown) => Promise<unknown>,
  ) => Promise<unknown>;
};

function installLocks(manager: LockManagerDouble) {
  Object.defineProperty(navigator, "locks", { configurable: true, value: manager });
}

function removeLocks() {
  Reflect.deleteProperty(navigator, "locks");
}

beforeEach(() => {
  localStorage.clear();
  removeLocks();
});

afterEach(() => {
  localStorage.clear();
  removeLocks();
  vi.restoreAllMocks();
});

describe("paymentVerifyClaim", () => {
  it("lets one tab verify and makes the other adopt the finalized order", async () => {
    expect(hasPaymentVerifyClaimLockSupport()).toBe(false);
    let verifyCalls = 0;

    const winner = await acquirePaymentVerifyClaim("u1", "pay:1", {
      waitMs: 1_000,
      pollMs: 1,
    });
    expect(winner.status).toBe("acquired");

    // The second tab sees the SAME persisted proof and starts waiting.
    const loserPromise = acquirePaymentVerifyClaim("u1", "pay:1", {
      waitMs: 1_000,
      pollMs: 1,
    });
    // The winner posts verify exactly once, finalizes, and publishes the id.
    verifyCalls += 1;
    if (winner.status === "acquired") winner.claim.release("ord_final");

    const loser = await loserPromise;
    expect(loser).toEqual({ status: "finalized", orderId: "ord_final" });
    expect(verifyCalls).toBe(1);
  });

  it("releases on a non-finalized outcome so another tab can retry", async () => {
    const first = await acquirePaymentVerifyClaim("u1", "pay:2");
    expect(first.status).toBe("acquired");
    if (first.status === "acquired") first.claim.release();

    const second = await acquirePaymentVerifyClaim("u1", "pay:2");
    expect(second.status).toBe("acquired");
    if (second.status === "acquired") second.claim.release();
  });

  it("ignores a stale claim once its timestamp has expired", async () => {
    localStorage.setItem(
      paymentVerifyClaimKey("u1", "pay:3"),
      JSON.stringify({
        uid: "u1",
        scope: "pay:3",
        token: "crashed-tab",
        expiresAtMs: Date.now() - 1,
        updatedAtMs: Date.now() - 60_000,
      }),
    );

    const outcome = await acquirePaymentVerifyClaim("u1", "pay:3", {
      waitMs: 50,
      pollMs: 1,
    });
    expect(outcome.status).toBe("acquired");
    if (outcome.status === "acquired") outcome.claim.release();
  });

  it("reports busy (keeping the guard) when the holder never finishes", async () => {
    const first = await acquirePaymentVerifyClaim("u1", "pay:4");
    expect(first.status).toBe("acquired");

    const loser = await acquirePaymentVerifyClaim("u1", "pay:4", {
      waitMs: 20,
      pollMs: 1,
    });
    expect(loser).toEqual({ status: "busy" });

    if (first.status === "acquired") first.claim.release();
  });

  it("does not block a different payment scope on the same account", async () => {
    const first = await acquirePaymentVerifyClaim("u1", "pay:5a");
    const other = await acquirePaymentVerifyClaim("u1", "pay:5b");
    expect(first.status).toBe("acquired");
    expect(other.status).toBe("acquired");
    if (first.status === "acquired") first.claim.release();
    if (other.status === "acquired") other.claim.release();
  });

  it("serializes through Web Locks and still publishes the finalized result", async () => {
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
    expect(hasPaymentVerifyClaimLockSupport()).toBe(true);

    const winner = await acquirePaymentVerifyClaim("u1", "pay:6", {
      waitMs: 1_000,
      pollMs: 1,
    });
    expect(winner.status).toBe("acquired");

    const loserPromise = acquirePaymentVerifyClaim("u1", "pay:6", {
      waitMs: 1_000,
      pollMs: 1,
    });
    if (winner.status === "acquired") winner.claim.release("ord_6");

    const loser = await loserPromise;
    expect(loser).toEqual({ status: "finalized", orderId: "ord_6" });
  });
});
