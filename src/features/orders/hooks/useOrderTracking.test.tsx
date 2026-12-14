/** @vitest-environment jsdom */
/**
 * Review lane 5, finding 2 — the offline handler must preserve terminal
 * states. A network blip after the order completed/cancelled kept overwriting
 * the truth with `status: "offline"`. This drives the REAL hook (route suites
 * only ever mock it) through reach-terminal → offline → assert still terminal,
 * plus the active-state control where offline still applies.
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const subscription = vi.hoisted(() => ({
  listener: null as ((snap: unknown) => void) | null,
  stop: vi.fn(),
  refresh: vi.fn(async () => {}),
}));

vi.mock("@/features/orders/repositories/OrderRepository", () => ({
  orderRepository: {
    subscribeTracking: vi.fn((_id: string, listener: (snap: unknown) => void) => {
      subscription.listener = listener;
      return { stop: subscription.stop, refresh: subscription.refresh };
    }),
    getTracking: vi.fn(async () => ({ success: true, data: null })),
  },
}));

import { useOrderTracking } from "./useOrderTracking";
import type { OrderTrackingSnapshot } from "@/features/orders/models";

function activeSnapshot(): OrderTrackingSnapshot {
  return {
    orderId: "ord_track_1",
    status: {
      code: "OUT_FOR_DELIVERY",
      label: "Out for Delivery",
      kind: "in_progress",
      terminal: false,
    },
    steps: [],
    refreshedAt: new Date().toISOString(),
  } as unknown as OrderTrackingSnapshot;
}

function terminalSnapshot(kind: "completed" | "cancelled" | "failed"): OrderTrackingSnapshot {
  return {
    orderId: "ord_track_1",
    status: {
      code: kind === "completed" ? "DELIVERED" : "CANCELLED",
      label: kind,
      kind,
      terminal: true,
    },
    steps: [],
    refreshedAt: new Date().toISOString(),
  } as unknown as OrderTrackingSnapshot;
}

function Probe() {
  const tracking = useOrderTracking("ord_track_1");
  return <output data-status={tracking.status}>{tracking.status}</output>;
}

function ScopedProbe({ uid }: { uid: string | null }) {
  const tracking = useOrderTracking("ord_track_1", { uid });
  return <output data-status={tracking.status}>{tracking.status}</output>;
}

async function mountScoped(uid: string) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(<ScopedProbe uid={uid} />));
}

let host: HTMLDivElement;
let root: Root;

async function mountProbe() {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(<Probe />));
}

function emit(snapshot: OrderTrackingSnapshot) {
  act(() => subscription.listener?.(snapshot));
}

function goOffline() {
  act(() => window.dispatchEvent(new Event("offline")));
}

const statusOf = () => host.querySelector("output")?.getAttribute("data-status");

beforeEach(() => {
  subscription.listener = null;
  subscription.stop.mockClear();
  subscription.refresh.mockClear();
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.innerHTML = "";
});

describe("useOrderTracking offline handling", () => {
  it("keeps a completed order completed across an offline blip", async () => {
    await mountProbe();
    emit(terminalSnapshot("completed"));
    expect(statusOf()).toBe("completed");

    goOffline();
    expect(statusOf()).toBe("completed");
  });

  it("keeps a cancelled order cancelled across an offline blip", async () => {
    await mountProbe();
    emit(terminalSnapshot("cancelled"));
    expect(statusOf()).toBe("cancelled");

    goOffline();
    expect(statusOf()).toBe("cancelled");
  });

  it("still shows offline from an active tracking state", async () => {
    await mountProbe();
    emit(activeSnapshot());
    expect(statusOf()).toBe("tracking");

    goOffline();
    expect(statusOf()).toBe("offline");
  });

  it("still shows offline before any snapshot arrives", async () => {
    await mountProbe();
    expect(statusOf()).toBe("loading");

    goOffline();
    expect(statusOf()).toBe("offline");
  });
});

describe("useOrderTracking identity scope", () => {
  it("clears the previous account's snapshot and re-subscribes on a uid change", async () => {
    await mountScoped("uid-a");
    emit(activeSnapshot());
    expect(statusOf()).toBe("tracking");
    expect(subscription.stop).not.toHaveBeenCalled();

    await act(async () => root.render(<ScopedProbe uid="uid-b" />));

    // The previous account's snapshot is gone in the same commit that
    // observes the switch, and its transport has been torn down.
    expect(statusOf()).toBe("loading");
    expect(subscription.stop).toHaveBeenCalledTimes(1);
  });

  it("keeps the snapshot across a same-uid re-render", async () => {
    await mountScoped("uid-a");
    emit(activeSnapshot());
    expect(statusOf()).toBe("tracking");

    await act(async () => root.render(<ScopedProbe uid="uid-a" />));

    expect(statusOf()).toBe("tracking");
    expect(subscription.stop).not.toHaveBeenCalled();
  });
});
