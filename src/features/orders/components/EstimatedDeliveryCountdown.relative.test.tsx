/** @vitest-environment jsdom */
/**
 * The relative `estimatedMinutes` fallback must be anchored to the wall clock.
 *
 * It used to count down by exactly one second per interval callback, which
 * assumes the tab actually runs that callback every second. A backgrounded /
 * frozen tab is throttled and catches up with ONE callback: the display then
 * stays minutes behind the real clock. The component now records a deadline
 * when the estimate appears/changes and recomputes the remaining time from
 * Date.now() on every tick, so one late tick drops the display by the elapsed
 * wall-clock time, not by one second.
 *
 * The interval callback is captured manually (instead of advancing fake
 * timers) so "the tab was frozen for five minutes and fired exactly one tick"
 * is simulated exactly: all missed callbacks are skipped, as a throttled
 * browser does.
 */
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EstimatedDeliveryCountdown } from "./EstimatedDeliveryCountdown";
import type { OrderStatusMeta } from "../models";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const status = {
  code: "PREPARING",
  label: "Preparing",
  kind: "in_progress",
  terminal: false,
} as unknown as OrderStatusMeta;

const START_MS = new Date("2026-12-20T10:00:00.000Z").getTime();

let host: HTMLDivElement | null = null;
let root: ReturnType<typeof createRoot> | null = null;
let nowMs = START_MS;
let intervalCallbacks: Array<() => void> = [];

beforeEach(() => {
  nowMs = START_MS;
  intervalCallbacks = [];
  vi.spyOn(Date, "now").mockImplementation(() => nowMs);
  const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
  setIntervalSpy.mockImplementation(((handler: TimerHandler) => {
    intervalCallbacks.push(handler as () => void);
    return intervalCallbacks.length;
  }) as unknown as typeof setInterval);
});

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.restoreAllMocks();
});

interface CountdownProps {
  estimatedMinutes?: number;
  estimatedAt?: string | null;
}

async function renderCountdown(props: CountdownProps) {
  if (!host) {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  }
  await act(async () => {
    root?.render(<EstimatedDeliveryCountdown fulfillment="delivery" status={status} {...props} />);
  });
  return host;
}

/** Move the wall clock without running any interval callback (a frozen tab). */
function jumpClock(ms: number) {
  nowMs += ms;
}

/** Fire exactly one interval callback, as a throttled tab does on resume. */
async function fireOneThrottledTick() {
  expect(intervalCallbacks.length).toBeGreaterThan(0);
  await act(async () => {
    for (const callback of [...intervalCallbacks]) callback();
  });
}

describe("EstimatedDeliveryCountdown relative estimate follows the wall clock", () => {
  it("drops ~5 minutes after a 5-minute freeze and a single tick (not 1 second)", async () => {
    const el = await renderCountdown({ estimatedMinutes: 10 });
    expect(el.textContent).toContain("10:00");

    jumpClock(5 * 60_000);
    await fireOneThrottledTick();

    expect(el.textContent).toContain("5:00");
    expect(el.textContent).not.toContain("9:59");
  });

  it("re-anchors the deadline when estimatedMinutes changes, from that moment", async () => {
    const el = await renderCountdown({ estimatedMinutes: 5 });
    expect(el.textContent).toContain("5:00");

    // Two minutes pass with no tick, then the parent sends a new estimate.
    jumpClock(2 * 60_000);
    await renderCountdown({ estimatedMinutes: 10 });
    expect(el.textContent).toContain("10:00");

    jumpClock(5 * 60_000);
    await fireOneThrottledTick();
    expect(el.textContent).toContain("5:00");
  });

  it("does not restart the countdown when the same estimatedMinutes re-renders", async () => {
    const el = await renderCountdown({ estimatedMinutes: 5 });
    jumpClock(2 * 60_000);
    await fireOneThrottledTick();
    expect(el.textContent).toContain("3:00");

    await renderCountdown({ estimatedMinutes: 5 });
    expect(el.textContent).toContain("3:00");
  });

  it("clamps at 0:00 once the relative deadline has passed", async () => {
    const el = await renderCountdown({ estimatedMinutes: 5 });
    jumpClock(6 * 60_000);
    await fireOneThrottledTick();
    expect(el.textContent).toContain("0:00");
  });

  it("still prefers an absolute estimatedAt over estimatedMinutes", async () => {
    const el = await renderCountdown({
      estimatedMinutes: 10,
      estimatedAt: new Date(START_MS + 90_000).toISOString(),
    });
    expect(el.textContent).toContain("1:30");
    expect(el.textContent).not.toContain("10:00");
    expect(el.textContent).not.toContain("Overdue");
  });
});
