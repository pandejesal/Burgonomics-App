/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { byId } = vi.hoisted(() => ({ byId: vi.fn() }));
vi.mock("@/features/stores/services/storesService", () => ({ storesService: { byId } }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/features/orders/services/ordersService", () => ({
  ordersService: { cancelOrder: vi.fn() },
}));

const { OrderCancellationGrace } =
  await import("@/features/tracking/components/OrderCancellationGrace");
import { ordersService } from "@/features/orders/services/ordersService";
import {
  COUNTER_UPI_CANCEL_PENDING_COPY,
  COUNTER_UPI_RETURN_PENDING_COPY,
} from "@/features/orders/utils/refundCopy";
import { toast } from "sonner";
import type { Order } from "@/features/orders/models";

/**
 * The 60s free-cancellation window is measured from the real placement
 * timestamp. When that timestamp is missing or unreadable the window cannot be
 * verified, so the card must NOT render a countdown and must NOT offer a
 * one-tap cancel — it falls back to the call-store / support branch, exactly
 * like the route-level `CancellationGraceCard`.
 */

const order = (overrides: Record<string, unknown> = {}) =>
  ({
    id: "ord_grace_test",
    shortCode: "BG-GRACE9",
    status: { code: "PLACED", label: "Placed", kind: "in_progress", terminal: false },
    fulfillment: "takeaway",
    store: {
      id: "store_satellite",
      name: "Burgonomics Satellite",
      address: "Satellite, Ahmedabad",
      phone: "+919812345678",
    },
    items: [{ name: "Hero Burger", quantity: 1, unitPrice: 249 }],
    totals: { subtotal: 249, taxes: 12, deliveryFee: 0, grandTotal: 261 },
    payment: { method: "cash", label: "Cash", status: "pending" },
    ...overrides,
  }) as unknown as Order;

async function mount(element: React.ReactElement) {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(element));
  return {
    host,
    unmount: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

beforeEach(() => {
  byId.mockReset();
  byId.mockResolvedValue({ success: true, data: null });
});
afterEach(() => {
  document.body.innerHTML = "";
});

describe("OrderCancellationGrace — unverifiable placement time", () => {
  it("does not grant a countdown or cancel when placedAt is undefined", async () => {
    const { host, unmount } = await mount(
      <OrderCancellationGrace order={order({ placedAt: undefined })} />,
    );

    // The old fail-open read "0 seconds ago" and showed a full 60s window.
    expect(host.textContent).not.toContain("Free cancellation");
    expect(
      [...host.querySelectorAll("button")].some((b) =>
        (b.textContent ?? "").includes("Cancel Order"),
      ),
      "no one-tap cancel without a readable placement time",
    ).toBe(false);

    // Falls back to the honest support / call-store branch.
    expect(host.textContent).toContain("Need help or cancellation?");
    expect(host.textContent).toContain("couldn't confirm when this order was placed");
    expect(host.querySelector('a[href^="tel:"]')?.getAttribute("href")).toBe("tel:+919812345678");
    await unmount();
  });

  it("does not grant a countdown or cancel when placedAt is unparseable", async () => {
    const { host, unmount } = await mount(
      <OrderCancellationGrace order={order({ placedAt: "not-a-timestamp" })} />,
    );

    expect(host.textContent).not.toContain("Free cancellation");
    expect(host.textContent).not.toContain("Cancel Order");
    expect(host.textContent).toContain("Need help or cancellation?");
    await unmount();
  });

  it("still shows the live countdown for a readable timestamp inside the window", async () => {
    const { host, unmount } = await mount(
      <OrderCancellationGrace
        order={order({ placedAt: new Date(Date.now() - 10_000).toISOString() })}
      />,
    );

    expect(host.textContent).toContain("Free cancellation for 0:50 more");
    expect(
      [...host.querySelectorAll("button")].some((b) =>
        (b.textContent ?? "").includes("Cancel Order"),
      ),
    ).toBe(true);
    expect(host.textContent).not.toContain("Need help or cancellation?");
    await unmount();
  });

  it("closes the window for an old timestamp instead of counting down", async () => {
    const { host, unmount } = await mount(
      <OrderCancellationGrace
        order={order({ placedAt: new Date(Date.now() - 120_000).toISOString() })}
      />,
    );

    expect(host.textContent).not.toContain("Free cancellation");
    expect(host.textContent).toContain("The free-cancellation window has closed");
    await unmount();
  });
});

describe("OrderCancellationGrace — counter-UPI cancellation copy", () => {
  beforeEach(() => {
    vi.mocked(ordersService.cancelOrder).mockReset();
    vi.mocked(toast.success).mockReset();
    vi.mocked(ordersService.cancelOrder).mockResolvedValue({ success: true, data: order() });
  });

  it("never calls a till payment free or promises a gateway refund", async () => {
    const counterUpi = order({
      placedAt: new Date(Date.now() - 10_000).toISOString(),
      payment: {
        method: "upi",
        label: "Paid at counter",
        status: "completed",
        refundStatus: "PENDING_APPROVAL",
      },
      receiptEvidence: {
        kind: "counter_upi",
        paise: 26100,
        stampedAtMs: 1763800000000,
        by: "server",
      },
      counterUpiCollectedPaise: 26100,
    });
    const { host, unmount } = await mount(<OrderCancellationGrace order={counterUpi} />);

    expect(host.textContent).toContain(COUNTER_UPI_RETURN_PENDING_COPY);
    expect(host.textContent).toContain("Cancellation is available. Cancel order.");
    expect(host.textContent).not.toMatch(
      /free cancellation|free of charge|refund to the original method|₹/i,
    );

    const cancel = [...host.querySelectorAll("button")].find((button) =>
      (button.textContent ?? "").includes("Cancel Order"),
    );
    await act(async () => cancel!.click());
    await act(async () => {});
    expect(toast.success).toHaveBeenCalledWith(COUNTER_UPI_CANCEL_PENDING_COPY);
    await unmount();
  });
});

describe("OrderCancellationGrace — cancel success is only claimed with a cancelled order", () => {
  beforeEach(() => {
    vi.mocked(ordersService.cancelOrder).mockReset();
    vi.mocked(toast.success).mockReset();
    vi.mocked(toast.error).mockReset();
  });

  it("does not toast success or call onCancelled when the service returns ok(null)", async () => {
    // F1 regression: a cold/evicted cache returned {success:true,data:null}
    // before any POST. The card must show an error, not "Order cancelled".
    vi.mocked(ordersService.cancelOrder).mockResolvedValue({ success: true, data: null });
    const onCancelled = vi.fn();
    const { host, unmount } = await mount(
      <OrderCancellationGrace
        order={order({ placedAt: new Date(Date.now() - 10_000).toISOString() })}
        onCancelled={onCancelled}
      />,
    );

    const cancel = [...host.querySelectorAll("button")].find((button) =>
      (button.textContent ?? "").includes("Cancel Order"),
    );
    await act(async () => cancel!.click());
    await act(async () => {});

    expect(ordersService.cancelOrder).toHaveBeenCalledWith("ord_grace_test");
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalled();
    expect(onCancelled).not.toHaveBeenCalled();
    await unmount();
  });

  it("keeps the existing success copy and onCancelled for a warm cache (order returned)", async () => {
    vi.mocked(ordersService.cancelOrder).mockResolvedValue({
      success: true,
      data: order(),
    });
    const onCancelled = vi.fn();
    const { host, unmount } = await mount(
      <OrderCancellationGrace
        order={order({ placedAt: new Date(Date.now() - 10_000).toISOString() })}
        onCancelled={onCancelled}
      />,
    );

    const cancel = [...host.querySelectorAll("button")].find((button) =>
      (button.textContent ?? "").includes("Cancel Order"),
    );
    await act(async () => cancel!.click());
    await act(async () => {});

    expect(toast.success).toHaveBeenCalledWith(
      "Order cancelled. Any payment is being refunded to the original method.",
    );
    expect(toast.error).not.toHaveBeenCalled();
    expect(onCancelled).toHaveBeenCalledTimes(1);
    await unmount();
  });
});
