/** @vitest-environment jsdom */
/**
 * `subscribeTracking` lifecycle latching & visibility pause:
 * - once `getTracking` reports a terminal status, the timer is cleared and the
 *   Firestore `onSnapshot` listener is unsubscribed (unrelated writes to
 *   `orders/{id}` such as rating / whatsappOptIn no longer trigger server
 *   `getTracking` reads), and `refresh()` / timers / visibility / snapshot
 *   triggers cannot start another fetch;
 * - hidden tabs (`document.visibilityState === "hidden"`) do not poll on timer
 *   or pull on snapshot events, and resume immediately + on a single cadence
 *   when visible again;
 * - `stop()` removes the `visibilitychange` listener and tears down everything.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ok, type ApiResult } from "@/core/network/http";

const fs = vi.hoisted(() => ({
  activeCount: 0,
  listeners: [] as Array<(snapshot: { exists: () => boolean }) => void>,
  unsubs: [] as Array<ReturnType<typeof vi.fn>>,
}));

vi.mock("@/core/config/firebase", () => ({ db: {} }));
vi.mock("firebase/firestore", () => ({
  doc: (_db: unknown, _collection: string, docId: string) => ({ docId }),
  onSnapshot: (_ref: unknown, next: (snapshot: { exists: () => boolean }) => void) => {
    fs.listeners.push(next);
    fs.activeCount += 1;
    let active = true;
    const unsub = vi.fn(() => {
      if (!active) return;
      active = false;
      fs.activeCount -= 1;
    });
    fs.unsubs.push(unsub);
    return unsub;
  },
}));
vi.mock("@/features/cart/repositories/CartRepository", () => ({
  cartRepository: { calculateTotals: vi.fn() },
}));
vi.mock("@/features/payments/services/onlineDraftService", () => ({
  createOnlineDraftOnServer: vi.fn(),
}));
vi.mock("@/features/orders/services/ordersService", () => ({ ordersService: {} }));

import { OrderRepository } from "./OrderRepository";
import type { OrderStatusKind, OrderTrackingSnapshot } from "@/features/orders/models";

type TrackingResult = ApiResult<OrderTrackingSnapshot | null>;

function trackingSnapshot(
  code: string,
  kind: OrderStatusKind,
  terminal = false,
): OrderTrackingSnapshot {
  return {
    orderId: "ord_1",
    status: { code, label: code, kind, terminal },
    steps: [],
    refreshedAt: "2026-12-29T00:00:00.000Z",
  };
}

let visibilityState: DocumentVisibilityState;
let originalVisibilityDescriptor: PropertyDescriptor | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  fs.activeCount = 0;
  fs.listeners.length = 0;
  fs.unsubs.length = 0;
  visibilityState = "visible";
  originalVisibilityDescriptor =
    Object.getOwnPropertyDescriptor(document, "visibilityState") ??
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(document), "visibilityState");
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visibilityState,
  });
});

afterEach(() => {
  if (originalVisibilityDescriptor) {
    Object.defineProperty(document, "visibilityState", originalVisibilityDescriptor);
  } else {
    Reflect.deleteProperty(document, "visibilityState");
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function flush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

describe("OrderRepository.subscribeTracking terminal latch", () => {
  it("unsubscribes Firestore onSnapshot and never fetches again after an initial terminal result", async () => {
    const getTracking = vi
      .fn()
      .mockResolvedValue(ok(trackingSnapshot("DELIVERED", "completed", true)));
    const listener = vi.fn();
    const repository = new OrderRepository({ getTracking } as never);

    const sub = repository.subscribeTracking("ord_1", listener, { intervalMs: 100 });
    await flush();

    expect(getTracking).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(fs.activeCount).toBe(0); // onSnapshot unsubscribed (or never attached)
    for (const unsub of fs.unsubs) {
      expect(unsub).toHaveBeenCalledTimes(1);
    }

    await vi.advanceTimersByTimeAsync(1000);
    for (const cb of fs.listeners) cb({ exists: () => true });
    await sub.refresh();
    await flush();

    expect(getTracking).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(1);
    sub.stop();
  });

  it("latches on a terminal transition from a snapshot trigger and ignores later doc writes", async () => {
    const getTracking = vi
      .fn()
      .mockResolvedValueOnce(ok(trackingSnapshot("OUT_FOR_DELIVERY", "in_progress")))
      .mockResolvedValueOnce(ok(trackingSnapshot("CANCELLED", "cancelled", true)));
    const listener = vi.fn();
    const repository = new OrderRepository({ getTracking } as never);

    const sub = repository.subscribeTracking("ord_1", listener, { intervalMs: 1000 });
    await flush();

    expect(getTracking).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(fs.listeners.length).toBe(1));
    expect(fs.activeCount).toBe(1);

    // Order reaches terminal status via a Firestore-triggered pull.
    fs.listeners[0]({ exists: () => true });
    await flush();

    expect(getTracking).toHaveBeenCalledTimes(2);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(listener.mock.calls[1][0]).toMatchObject({ status: { code: "CANCELLED" } });
    expect(fs.activeCount).toBe(0);
    expect(fs.unsubs[0]).toHaveBeenCalledTimes(1);

    // Later unrelated writes (rating / whatsappOptIn) + poll interval + manual refresh:
    for (const cb of fs.listeners) cb({ exists: () => true });
    await vi.advanceTimersByTimeAsync(10_000);
    await sub.refresh();
    document.dispatchEvent(new Event("visibilitychange"));
    await flush();

    expect(getTracking).toHaveBeenCalledTimes(2);
    expect(listener).toHaveBeenCalledTimes(2);
    sub.stop();
  });
});

describe("OrderRepository.subscribeTracking hidden-tab pause", () => {
  it("skips timer and snapshot pulls while hidden, resumes immediately on visible with one cadence", async () => {
    const getTracking = vi
      .fn()
      .mockResolvedValue(ok(trackingSnapshot("PREPARING", "in_progress", false)));
    const listener = vi.fn();
    const repository = new OrderRepository({ getTracking } as never);

    const sub = repository.subscribeTracking("ord_1", listener, { intervalMs: 1000 });
    await flush();
    await vi.waitFor(() => expect(fs.listeners.length).toBe(1));
    expect(getTracking).toHaveBeenCalledTimes(1);

    visibilityState = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(3500); // > 3 poll intervals while hidden
    expect(getTracking).toHaveBeenCalledTimes(1); // no background polls

    fs.listeners[0]({ exists: () => true }); // hidden snapshot event
    await vi.advanceTimersByTimeAsync(500);
    expect(getTracking).toHaveBeenCalledTimes(1); // no snapshot-triggered server read

    // Becoming visible triggers one immediate pull + a single re-armed timer.
    visibilityState = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    await flush();
    expect(getTracking).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(999);
    expect(getTracking).toHaveBeenCalledTimes(2); // no early/double timer
    await vi.advanceTimersByTimeAsync(1);
    expect(getTracking).toHaveBeenCalledTimes(3); // exactly one scheduled tick

    sub.stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(getTracking).toHaveBeenCalledTimes(3);
  });

  it("stop() removes the visibilitychange listener and blocks every future trigger", async () => {
    const addSpy = vi.spyOn(document, "addEventListener");
    const removeSpy = vi.spyOn(document, "removeEventListener");
    const getTracking = vi
      .fn()
      .mockResolvedValue(ok(trackingSnapshot("PREPARING", "in_progress", false)));
    const repository = new OrderRepository({ getTracking } as never);

    const sub = repository.subscribeTracking("ord_1", vi.fn(), { intervalMs: 1000 });
    await flush();
    await vi.waitFor(() => expect(fs.listeners.length).toBe(1));
    expect(getTracking).toHaveBeenCalledTimes(1);
    expect(fs.activeCount).toBe(1);

    const added = addSpy.mock.calls.find(([type]) => type === "visibilitychange");
    expect(added).toBeDefined();
    const handler = added![1];

    sub.stop();

    expect(fs.activeCount).toBe(0);
    expect(
      removeSpy.mock.calls.some(([type, h]) => type === "visibilitychange" && h === handler),
    ).toBe(true);

    visibilityState = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    for (const cb of fs.listeners) cb({ exists: () => true });
    await vi.advanceTimersByTimeAsync(10_000);
    await sub.refresh();
    await flush();

    expect(getTracking).toHaveBeenCalledTimes(1);
  });
});
