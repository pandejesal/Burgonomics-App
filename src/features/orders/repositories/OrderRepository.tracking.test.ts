/** @vitest-environment jsdom */
/**
 * W10-R1-F5 — the tracking surface used to start a NEW `getTracking` chain for
 * every trigger (poll tick, manual `refresh()`, Firestore snapshot event), so
 * two responses could settle out of order and an older snapshot could overwrite
 * a newer status. One in-flight pull per subscription now serves all callers
 * (coalescing), and a thrown transport error clears that latch instead of
 * leaving a dead promise behind.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ok, type ApiResult } from "@/core/network/http";

const fs = vi.hoisted(() => ({
  listeners: [] as Array<(snapshot: { exists: () => boolean }) => void>,
}));

vi.mock("@/core/config/firebase", () => ({ db: {} }));
vi.mock("firebase/firestore", () => ({
  doc: (_db: unknown, _collection: string, docId: string) => ({ docId }),
  onSnapshot: (_ref: unknown, next: (snapshot: { exists: () => boolean }) => void) => {
    fs.listeners.push(next);
    return () => undefined;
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
    refreshedAt: "2026-12-18T00:00:00.000Z",
  };
}

/** A service whose `getTracking` settles only when the test releases it. */
function deferredService() {
  const calls: Array<{
    resolve: (result: TrackingResult) => void;
    reject: (error: unknown) => void;
  }> = [];
  const getTracking = vi.fn(
    () =>
      new Promise<TrackingResult>((resolve, reject) => {
        calls.push({ resolve, reject });
      }),
  );
  return { service: { getTracking }, calls, getTracking };
}

beforeEach(() => {
  fs.listeners.length = 0;
});

describe("tracking refresh coalescing", () => {
  it("shares one in-flight request between overlapping refreshes", async () => {
    const { service, calls, getTracking } = deferredService();
    const listener = vi.fn();
    const repository = new OrderRepository(service as never);

    const sub = repository.subscribeTracking("ord_1", listener, { intervalMs: 30_000 });
    try {
      // The subscription's initial pull is already in flight.
      expect(getTracking).toHaveBeenCalledTimes(1);

      const first = sub.refresh();
      const second = sub.refresh();
      // Overlap is coalesced: no second chain, so no reordering window.
      expect(getTracking).toHaveBeenCalledTimes(1);

      calls[0].resolve(ok(trackingSnapshot("OUT_FOR_DELIVERY", "in_progress")));
      await Promise.all([first, second]);

      expect(listener).toHaveBeenCalledTimes(1);
      expect(getTracking).toHaveBeenCalledTimes(1);
    } finally {
      sub.stop();
    }
  });

  it("a snapshot event during a pull joins it instead of starting a chain", async () => {
    const { service, calls, getTracking } = deferredService();
    const listener = vi.fn();
    const repository = new OrderRepository(service as never);

    const sub = repository.subscribeTracking("ord_1", listener, { intervalMs: 30_000 });
    try {
      // Wait for the onSnapshot binding (dynamic import) before firing at it.
      await vi.waitFor(() => expect(fs.listeners).toHaveLength(1));

      fs.listeners[0]({ exists: () => true });
      expect(getTracking).toHaveBeenCalledTimes(1);

      calls[0].resolve(ok(trackingSnapshot("PREPARING", "in_progress")));
      await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(1));
      expect(getTracking).toHaveBeenCalledTimes(1);
    } finally {
      sub.stop();
    }
  });

  it("clears the latch after a thrown failure so the next refresh retries", async () => {
    const { service, calls, getTracking } = deferredService();
    const listener = vi.fn();
    const onError = vi.fn();
    const repository = new OrderRepository(service as never);

    const sub = repository.subscribeTracking("ord_1", listener, {
      intervalMs: 30_000,
      onError,
    });
    try {
      calls[0].resolve(ok(trackingSnapshot("CONFIRMED", "upcoming")));
      await sub.refresh(); // joins the initial pull, then returns
      expect(listener).toHaveBeenCalledTimes(1);

      const retry = sub.refresh();
      // A transport blow-up (not a returned failure) must not wedge the latch.
      calls[1].reject(new Error("network down"));
      await retry;

      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({ code: "TRACKING_REFRESH_FAILED" }),
      );

      const recovered = sub.refresh();
      expect(getTracking).toHaveBeenCalledTimes(3);
      calls[2].resolve(ok(trackingSnapshot("READY", "in_progress")));
      await recovered;

      expect(listener).toHaveBeenCalledTimes(2);
      expect(listener.mock.calls[1][0]).toMatchObject({
        status: { code: "READY" },
      });
    } finally {
      sub.stop();
    }
  });

  it("stops delivering after stop(), including an in-flight pull", async () => {
    const { service, calls, getTracking } = deferredService();
    const listener = vi.fn();
    const repository = new OrderRepository(service as never);

    const sub = repository.subscribeTracking("ord_1", listener, { intervalMs: 30_000 });
    sub.stop();
    calls[0].resolve(ok(trackingSnapshot("READY", "in_progress")));
    await vi.waitFor(() => expect(getTracking).toHaveBeenCalledTimes(1));

    expect(listener).not.toHaveBeenCalled();
  });
});
