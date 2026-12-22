/** @vitest-environment jsdom */
/**
 * Regression: COD/zero-due cash deliveries must see their server-minted
 * hand-over code (eligibility previously demanded payment.status "paid"),
 * and REFUNDED/REFUNDING orders must hit a terminal tracking branch instead
 * of rendering as active stage 1 ("awaiting kitchen confirmation").
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Order } from "@/features/orders/models";
import { getTrackingStateFromOrder } from "../hooks/usePorterLiveTracking";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
const request = vi.hoisted(() => vi.fn());
vi.mock("../services/deliveryCodeService", () => ({ retrieveDeliveryCode: request }));
vi.mock("@/features/auth/state/authStore", async () => {
  const { create } = await import("zustand");
  return {
    useAuthStore: create(() => ({
      status: "authenticated",
      accessToken: "fixture",
      user: { id: "owner-a", phone: "+910000000001" },
    })),
    selectIsAuthenticated: (s: {
      status: string;
      accessToken: string | null;
      user: { id: string; phone: string } | null;
    }) => s.status === "authenticated" && !!s.accessToken && !!s.user?.id && !!s.user?.phone,
  };
});
import { useAuthStore } from "@/features/auth/state/authStore";
import { DeliveryCodeCard } from "./DeliveryCodeCard";

const order = (overrides: Partial<Order> = {}): Order =>
  ({
    id: "order-a",
    shortCode: "BG-A",
    fulfillment: "delivery",
    status: {
      code: "OUT_FOR_DELIVERY",
      label: "Out for delivery",
      kind: "in_progress",
      terminal: false,
    },
    payment: { status: "paid", method: "online", label: "Paid" },
    deliveryOtpVersion: 2,
    ...overrides,
  }) as Order;
const success = () => ({
  success: true,
  data: { orderId: "order-a", deliveryOtp: "4826", version: 2 },
});

let container: HTMLDivElement;
let root: Root;
let mounted = true;
const code = () => container.querySelector("[data-sensitive=delivery-code]")?.textContent;

beforeEach(() => {
  vi.clearAllMocks();
  useAuthStore.setState({
    status: "authenticated",
    accessToken: "fixture",
    user: { id: "owner-a", phone: "+910000000001" },
  });
  request.mockResolvedValue(success());
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  mounted = true;
});
afterEach(async () => {
  if (mounted) await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe("cash (COD / zero-due) delivery code eligibility", () => {
  it.each([
    { payment: { status: "CASH_PENDING", method: "cod", label: "Cash on delivery" } },
    { payment: { status: "PAY_AT_STORE", method: "cod", label: "Pay at store" } },
    { payment: { status: "pending", method: "cod", label: "Cash on delivery" } },
  ])("shows the server-minted code for cash payment %j", async (overrides) => {
    await act(async () =>
      root.render(
        <DeliveryCodeCard order={order(overrides as Partial<Order>)} orderId="order-a" />,
      ),
    );
    expect(request).toHaveBeenCalledWith("order-a", "owner-a", expect.any(AbortSignal));
    expect(code()).toBe("4826");
  });

  it("still hides the code for an unpaid online order", async () => {
    await act(async () =>
      root.render(
        <DeliveryCodeCard
          order={order({ payment: { status: "pending", method: "online", label: "Pending" } })}
          orderId="order-a"
        />,
      ),
    );
    expect(container.textContent).toBe("");
    expect(request).not.toHaveBeenCalled();
  });
});

describe("REFUNDED / REFUNDING tracking terminal branch", () => {
  const refundOrder = (codeValue: string) =>
    order({
      status: { code: codeValue, label: codeValue, kind: "unknown", terminal: false },
      payment: { status: "refunded", method: "online", label: "Refunded" },
    });

  it("REFUNDED renders terminally, not as active stage 1", () => {
    const state = getTrackingStateFromOrder(refundOrder("REFUNDED"));
    expect(state.stageName).toBe("Order Refunded");
    expect(state.stageDescription).toContain("refunded");
    expect(state.isCancelled).toBe(true);
    expect(state.isDelivered).toBe(false);
    expect(state.awaitingCourier).toBe(false);
    expect(state.etaMinutes).toBeNull();
    expect(state.stageDescription).not.toContain("awaiting kitchen confirmation");
  });

  it("REFUNDING renders terminally, not as active stage 1", () => {
    const state = getTrackingStateFromOrder(refundOrder("REFUNDING"));
    expect(state.stageName).toBe("Refund in Progress");
    expect(state.stageDescription).toContain("being processed");
    expect(state.stageDescription).toContain("no longer in progress");
    expect(state.isCancelled).toBe(true);
    expect(state.isDelivered).toBe(false);
    expect(state.stageDescription).not.toContain("awaiting kitchen confirmation");
  });
});

describe("REFUNDED / REFUNDING through the catalog-normalized meta (W20-R1 F02)", () => {
  // The catalog maps REFUNDED to kind "cancelled" / terminal true. The raw
  // shape above (kind unknown) bypassed the generic cancelled branch, so the
  // regression only shows with the normalized meta.
  const normalized = (codeValue: string) =>
    order({
      status: { code: codeValue, label: codeValue, kind: "cancelled", terminal: true },
      payment: { status: "pending", method: "online", label: "Payment" },
    });

  it("REFUNDED still renders the completed-refund copy, not Order Cancelled", () => {
    const state = getTrackingStateFromOrder(normalized("REFUNDED"));
    expect(state.stageName).toBe("Order Refunded");
    expect(state.stageDescription).toBe(
      "This order was refunded. Your refund has been released; banks usually credit it within 5–7 business days.",
    );
    expect(state.isCancelled).toBe(true);
  });

  it("REFUNDING still renders refund-in-progress, not Order Cancelled", () => {
    const state = getTrackingStateFromOrder(normalized("REFUNDING"));
    expect(state.stageName).toBe("Refund in Progress");
    expect(state.stageDescription).toContain("being processed");
  });

  it("CANCELLED stays Order Cancelled and FAILED stays Order Failed", () => {
    expect(getTrackingStateFromOrder(normalized("CANCELLED")).stageName).toBe("Order Cancelled");
    expect(
      getTrackingStateFromOrder(
        order({
          status: { code: "FAILED", label: "Failed", kind: "failed", terminal: true },
        }),
      ).stageName,
    ).toBe("Order Failed");
  });

  it.each([
    ["top-level paymentStatus", { paymentStatus: "refunded" }],
    ["dotted payment.status", { "payment.status": "refunded" }],
  ])("reads refund truth from %s, not only the nested payment block", (_label, truth) => {
    const state = getTrackingStateFromOrder(
      order({
        status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
        payment: { status: "pending", method: "online", label: "Payment" },
        ...truth,
      } as never),
    );
    expect(state.stageDescription).toBe(
      "This order was cancelled. Your refund has been initiated.",
    );
  });
});
