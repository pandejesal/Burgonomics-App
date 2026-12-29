/** @vitest-environment jsdom */
/**
 * Manual `useOrderTracking().refresh()` regressions:
 *  - uses the subscription's coalesced `sub.refresh()` when available rather
 *    than launching an uncoordinated `orderRepository.getTracking` chain;
 *  - never flips a terminal (completed/cancelled) order to `"error"` on a
 *    failed refresh or a late subscription `onError`;
 *  - applies a monotonically increasing request sequence so an older manual
 *    response resolving later cannot overwrite a newer state.
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const harness = vi.hoisted(() => ({
  listener: null as ((snap: unknown) => void) | null,
  onError: null as ((e: { code: string; message: string }) => void) | null,
  exposeSubRefresh: true,
  stop: vi.fn(),
  subRefresh: vi.fn(async () => {}),
  getTracking: vi.fn(),
  subscribeTracking: vi.fn(),
}));

vi.mock("@/features/orders/repositories/OrderRepository", () => ({
  orderRepository: {
    subscribeTracking: harness.subscribeTracking,
    getTracking: harness.getTracking,
  },
}));

import { useOrderTracking } from "./useOrderTracking";
import type { OrderTrackingSnapshot } from "@/features/orders/models";

function snapshot(code: string, terminal = false): OrderTrackingSnapshot {
  return {
    orderId: "ord_track_1",
    status: {
      code,
      label: code,
      kind: code === "CANCELLED" ? "cancelled" : terminal ? "completed" : "in_progress",
      terminal,
    },
    steps: [],
    refreshedAt: new Date().toISOString(),
  } as unknown as OrderTrackingSnapshot;
}

let refreshFn: (() => Promise<void>) | null = null;

function Probe() {
  const tracking = useOrderTracking("ord_track_1");
  React.useEffect(() => {
    refreshFn = tracking.refresh;
  });
  return (
    <output
      data-status={tracking.status}
      data-code={tracking.snapshot?.status?.code ?? ""}
      data-error={tracking.error ?? ""}
    />
  );
}

let host: HTMLDivElement;
let root: Root;

async function mountProbe() {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(<Probe />));
}

function statusOf() {
  const el = host.querySelector("output")!;
  return {
    status: el.getAttribute("data-status"),
    code: el.getAttribute("data-code"),
    error: el.getAttribute("data-error"),
  };
}

async function runRefresh() {
  await act(async () => {
    await refreshFn?.();
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  harness.listener = null;
  harness.onError = null;
  harness.exposeSubRefresh = true;
  harness.stop.mockReset();
  harness.subRefresh.mockReset();
  harness.subRefresh.mockImplementation(async () => {});
  harness.getTracking.mockReset();
  harness.getTracking.mockResolvedValue({ success: true, data: snapshot("OUT_FOR_DELIVERY") });
  harness.subscribeTracking.mockReset();
  harness.subscribeTracking.mockImplementation(
    (
      _id: string,
      listener: (snap: unknown) => void,
      options?: { onError?: (e: { code: string; message: string }) => void },
    ) => {
      harness.listener = listener;
      harness.onError = options?.onError ?? null;
      return harness.exposeSubRefresh
        ? { stop: harness.stop, refresh: harness.subRefresh }
        : { stop: harness.stop };
    },
  );
});

afterEach(async () => {
  refreshFn = null;
  await act(async () => root.unmount());
  host.remove();
  document.body.innerHTML = "";
});

describe("useOrderTracking manual refresh", () => {
  it("delegates to sub.refresh() and applies the snapshot it emits, without calling getTracking", async () => {
    harness.subRefresh.mockImplementationOnce(async () => {
      harness.listener?.(snapshot("READY_FOR_PICKUP"));
    });
    await mountProbe();
    harness.getTracking.mockClear();

    await runRefresh();

    expect(harness.subRefresh).toHaveBeenCalledTimes(1);
    expect(harness.getTracking).not.toHaveBeenCalled();
    expect(statusOf()).toMatchObject({ status: "tracking", code: "READY_FOR_PICKUP" });
  });

  it("settles a lingering refreshing flag when sub.refresh() emits nothing", async () => {
    await mountProbe();
    act(() => harness.listener?.(snapshot("OUT_FOR_DELIVERY")));
    expect(statusOf().status).toBe("tracking");

    await runRefresh();

    expect(harness.subRefresh).toHaveBeenCalledTimes(1);
    expect(statusOf()).toMatchObject({ status: "tracking", code: "OUT_FOR_DELIVERY" });
  });

  it("does not let a late subscription onError overwrite a completed order", async () => {
    await mountProbe();
    act(() => harness.listener?.(snapshot("DELIVERED", true)));
    expect(statusOf().status).toBe("completed");

    act(() => harness.onError?.({ code: "TRACKING_REFRESH_FAILED", message: "poll failed" }));

    expect(statusOf()).toMatchObject({ status: "completed", code: "DELIVERED" });
  });

  it("does not let a failed manual refresh flip a completed or cancelled order to error", async () => {
    // Fallback path (no sub.refresh on handle) returning a failure result.
    harness.exposeSubRefresh = false;
    harness.getTracking.mockResolvedValue({
      success: false,
      error: { code: "NETWORK", message: "Network unreachable" },
    });
    await mountProbe();
    act(() => harness.listener?.(snapshot("DELIVERED", true)));
    expect(statusOf().status).toBe("completed");

    await runRefresh();
    expect(statusOf()).toMatchObject({ status: "completed", code: "DELIVERED" });

    // Thrown rejection from a rejecting sub.refresh() on a cancelled order.
    harness.exposeSubRefresh = true;
    harness.subRefresh.mockRejectedValueOnce(new Error("transport exploded"));
    await act(async () => root.unmount());
    host.remove();
    await mountProbe();
    act(() => harness.listener?.(snapshot("CANCELLED", true)));
    expect(statusOf().status).toBe("cancelled");

    await runRefresh();
    expect(statusOf()).toMatchObject({ status: "cancelled", code: "CANCELLED" });
  });

  it("still surfaces a manual refresh failure as error when the order is NOT terminal", async () => {
    harness.subRefresh.mockRejectedValueOnce(new Error("transport exploded"));
    await mountProbe();
    act(() => harness.listener?.(snapshot("OUT_FOR_DELIVERY")));

    await runRefresh();

    expect(statusOf().status).toBe("error");
  });

  it("prevents an older manual response resolving after a newer one from overwriting newer state", async () => {
    harness.exposeSubRefresh = false;
    const first = deferred<{ success: true; data: OrderTrackingSnapshot }>();
    const second = deferred<{ success: true; data: OrderTrackingSnapshot }>();
    harness.getTracking.mockReset();
    harness.getTracking.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    await mountProbe();
    act(() => harness.listener?.(snapshot("OUT_FOR_DELIVERY")));

    let p1!: Promise<void>;
    let p2!: Promise<void>;
    await act(async () => {
      p1 = refreshFn!();
      p2 = refreshFn!();
    });
    // Both started; newer request resolves first with PREPARING.
    await act(async () => {
      second.resolve({ success: true, data: snapshot("PREPARING") });
      await p2;
    });
    expect(statusOf()).toMatchObject({ status: "tracking", code: "PREPARING" });

    // Older request resolves later with a stale OUT_FOR_DELIVERY snapshot: dropped.
    await act(async () => {
      first.resolve({ success: true, data: snapshot("OUT_FOR_DELIVERY") });
      await p1;
    });
    expect(statusOf()).toMatchObject({ status: "tracking", code: "PREPARING" });
  });
});
