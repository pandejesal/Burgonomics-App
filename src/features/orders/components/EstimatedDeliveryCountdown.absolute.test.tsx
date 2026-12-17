/** @vitest-environment jsdom */
/**
 * The countdown must be computed from the ABSOLUTE estimatedAt timestamp:
 * a relative-minutes snapshot taken at page load keeps counting down from
 * a stale number and never admits the estimate has passed. Past the
 * estimate the component must say "Overdue", not freeze at 0:00.
 */
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { EstimatedDeliveryCountdown } from "./EstimatedDeliveryCountdown";
import type { OrderStatusMeta } from "../models";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const status = {
  code: "PREPARING",
  label: "Preparing",
  kind: "in_progress",
  terminal: false,
} as unknown as OrderStatusMeta;

let host: HTMLDivElement | null = null;
let root: ReturnType<typeof createRoot> | null = null;

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

async function mount(estimatedAt: string) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(
      <EstimatedDeliveryCountdown
        fulfillment="delivery"
        status={status}
        estimatedAt={estimatedAt}
      />,
    );
  });
  return host;
}

describe("EstimatedDeliveryCountdown from estimatedAt", () => {
  it("shows the remaining time derived from the absolute timestamp", async () => {
    const el = await mount(new Date(Date.now() + 90_000).toISOString());
    expect(el.textContent).toContain("1:30");
    expect(el.textContent).not.toContain("Overdue");
  });

  it("shows an overdue state once the estimate has passed", async () => {
    const el = await mount(new Date(Date.now() - 90_000).toISOString());
    expect(el.textContent).toContain("Overdue");
    expect(el.textContent).toContain("1:30 past estimate");
  });

  it("ignores an unparseable estimatedAt instead of showing 0:00", async () => {
    const el = await mount("not-a-date");
    expect(el.textContent).toContain("Estimate unavailable");
  });

  it("shows a completed state — never a countdown or 'Overdue' — for a delivered order", async () => {
    const delivered = {
      code: "DELIVERED",
      label: "Delivered",
      kind: "completed",
      terminal: true,
    } as unknown as OrderStatusMeta;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    // A past estimate would previously read "Overdue" on a delivered order.
    await act(async () => {
      root?.render(
        <EstimatedDeliveryCountdown
          fulfillment="delivery"
          status={delivered}
          estimatedAt={new Date(Date.now() - 3_600_000).toISOString()}
        />,
      );
    });
    const text = host.textContent ?? "";
    expect(text).toContain("Delivered");
    expect(text).toContain("This order is complete");
    expect(text).not.toContain("Overdue");
    expect(text).not.toContain("Time remaining");
  });

  it("labels the running value as 'Time remaining', not 'Minutes remaining'", async () => {
    const el = await mount(new Date(Date.now() + 90_000).toISOString());
    expect(el.textContent).toContain("Time remaining");
    expect(el.textContent).not.toContain("Minutes remaining");
  });
});
