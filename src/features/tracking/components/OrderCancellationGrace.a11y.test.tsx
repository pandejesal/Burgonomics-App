/** @vitest-environment jsdom */
/**
 * A11Y lane 2 (3) — a per-second live region floods screen readers.
 *
 * Pre-fix the 60s grace countdown wrapper carries role="status"
 * aria-live="polite", so AT speaks every tick for a minute and buries all
 * other output. These tests fail against the pre-fix source and pin:
 *  - no live region anywhere contains the ticking countdown digits,
 *  - a separate visually-hidden live region announces the state once
 *    ("Free cancellation is open. Cancel order.").
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
vi.mock("@/features/orders/services/ordersService", () => ({
  ordersService: { cancelOrder: vi.fn() },
}));
vi.mock("@/features/orders/hooks/useStorePhone", () => ({
  useStorePhone: () => "+911234567890",
}));

import { OrderCancellationGrace } from "./OrderCancellationGrace";
import type { Order } from "@/features/orders/models";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;
let host: HTMLDivElement | null = null;

const mount = async (ui: React.ReactElement) => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(ui));
};

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  host = null;
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

const graceOrder = () =>
  ({
    id: "ord_grace",
    shortCode: "A123",
    placedAt: new Date(Date.now() - 5_000).toISOString(),
    status: { code: "placed", terminal: false },
    totals: {},
  }) as unknown as Order;

const politeLiveRegions = () => Array.from(host!.querySelectorAll('[aria-live="polite"]'));

describe("OrderCancellationGrace countdown announcements (a11y)", () => {
  it("keeps the ticking countdown digits out of every live region", async () => {
    await mount(<OrderCancellationGrace order={graceOrder()} />);
    // Sanity: the visible countdown is still on screen …
    expect(host!.textContent).toMatch(/0:\d\d/);
    // … but no polite live region carries digits.
    const regions = politeLiveRegions();
    expect(regions.length).toBeGreaterThan(0);
    for (const region of regions) {
      expect(region.textContent).not.toMatch(/\d/);
    }
  });

  it("announces the free-cancellation state once in a visually-hidden region", async () => {
    await mount(<OrderCancellationGrace order={graceOrder()} />);
    const regions = politeLiveRegions();
    expect(regions).toHaveLength(1);
    const region = regions[0] as HTMLElement;
    expect(region.getAttribute("role")).toBe("status");
    expect(region.getAttribute("aria-atomic")).toBe("true");
    expect(region.className.split(/\s+/)).toContain("sr-only");
    expect(region.textContent).toContain("Free cancellation is open");
  });

  it("keeps the visible countdown itself free of live semantics", async () => {
    await mount(<OrderCancellationGrace order={graceOrder()} />);
    const countdown = Array.from(host!.querySelectorAll("span")).find((el) =>
      /0:\d\d/.test(el.textContent ?? ""),
    );
    expect(countdown).toBeDefined();
    expect(countdown!.closest('[aria-live], [role="status"]')).toBeNull();
  });
});
