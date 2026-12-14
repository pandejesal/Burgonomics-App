/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  hasCashLockSupport,
  withCashLock,
} from "./pendingCashOrder";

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

describe("withCashLock without Web Locks", () => {
  it("proceeds under the durable claim instead of throwing", async () => {
    expect(hasCashLockSupport()).toBe(false);
    await expect(withCashLock("u_lockless", async () => "ran")).resolves.toBe("ran");
  });

  it("still blocks a duplicate immediate submit and frees after completion", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = withCashLock(
      "u_lockless",
      async () => {
        await gate;
        return "first";
      },
      { ifAvailable: true },
    );
    // The same tab's in-memory single-flight refuses the duplicate at once.
    await expect(
      withCashLock("u_lockless", async () => "second", { ifAvailable: true }),
    ).resolves.toBeNull();
    release();
    await expect(first).resolves.toBe("first");
    await expect(
      withCashLock("u_lockless", async () => "third", { ifAvailable: true }),
    ).resolves.toBe("third");
  });

  it("blocks a second tab through the shared claim even with no in-memory state", async () => {
    vi.resetModules();
    const tabA = await import("./pendingCashOrder");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = tabA.withCashLock(
      "u_two_tabs",
      async () => {
        await gate;
        return "first";
      },
      { ifAvailable: true },
    );

    // A fresh module instance = another tab: its in-memory guard is empty, so
    // only the durable localStorage claim can refuse the duplicate.
    vi.resetModules();
    const tabB = await import("./pendingCashOrder");
    await expect(
      tabB.withCashLock("u_two_tabs", async () => "second", { ifAvailable: true }),
    ).resolves.toBeNull();

    release();
    await expect(first).resolves.toBe("first");
    await expect(
      tabB.withCashLock("u_two_tabs", async () => "third", { ifAvailable: true }),
    ).resolves.toBe("third");
  });

  it("recovers an expired claim left by a crashed tab", async () => {
    vi.resetModules();
    const tabA = await import("./pendingCashOrder");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const held = tabA.withCashLock(
      "u_crash",
      async () => {
        await gate;
        return "crashed";
      },
      { ifAvailable: true },
    );

    const claimKey = Object.keys(localStorage).find((entry) => entry.includes("lock-claim"));
    expect(claimKey).toBeTruthy();
    // The tab died: its heartbeat stopped and its claim is past the TTL.
    const record = JSON.parse(localStorage.getItem(claimKey!)!);
    localStorage.setItem(claimKey!, JSON.stringify({ ...record, expiresAtMs: Date.now() - 1 }));

    vi.resetModules();
    const tabB = await import("./pendingCashOrder");
    await expect(
      tabB.withCashLock("u_crash", async () => "recovered", { ifAvailable: true }),
    ).resolves.toBe("recovered");

    release();
    await held;
  });
});
