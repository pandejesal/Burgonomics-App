/** @vitest-environment jsdom */
/**
 * Money-honesty: the cancellation grace card must not promise a refund the
 * client cannot perform.
 *
 * (a) UNPAID PLACED order  → keeps today's copy ("free of charge"), button present.
 * (b) PAID CONFIRMED order  → copy names the store-confirmed refund and never
 *                             says "free of charge" unqualified.
 * (c) server refusal       → the server error is shown verbatim and the button
 *                             is usable again (not stuck).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("leaflet", () => ({
  default: {
    divIcon: () => ({}),
    icon: () => ({}),
    map: () => ({}),
    marker: () => ({}),
    latLng: () => ({}),
    latLngBounds: () => ({ fitBounds: () => {} }),
  },
}));

vi.mock("react-leaflet", () => ({
  MapContainer: ({ children }: any) => <div className="leaflet-map-mock">{children}</div>,
  TileLayer: () => null,
  Marker: () => null,
  Polyline: () => null,
  useMap: () => ({ setView: () => {}, fitBounds: () => {} }),
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock("@tanstack/react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-router")>();
  return {
    ...actual,
    Link: ({
      to,
      search,
      className,
      children,
      ...rest
    }: {
      to: string;
      search?: Record<string, string>;
      className?: string;
      children?: React.ReactNode;
    }) => (
      <a
        href={search ? `${to}?${new URLSearchParams(search).toString()}` : String(to)}
        className={className}
        {...rest}
      >
        {children}
      </a>
    ),
  };
});

vi.mock("@/features/orders/services/ordersService", () => ({
  ordersService: { cancelOrder: vi.fn() },
}));

import { CancellationGraceCard } from "./orders.$orderId.track";
import { ordersService } from "@/features/orders/services/ordersService";
import {
  COUNTER_UPI_CANCEL_PENDING_COPY,
  COUNTER_UPI_RETURN_PENDING_COPY,
} from "@/features/orders/utils/refundCopy";
import { toast } from "sonner";
import type { Order } from "../features/orders";

function buildOrder(overrides: Record<string, unknown> = {}) {
  return {
    id: "ord_honesty_1",
    shortCode: "BG-HONEST1",
    status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
    fulfillment: "delivery",
    store: { id: "s1", name: "Burgonomics CG Road", phone: "+91 98250 88991" },
    items: [{ name: "Smashed Burger", quantity: 1, unitPrice: 100 }],
    totals: { subtotal: 100, taxes: 5, deliveryFee: 0, grandTotal: 100 },
    placedAt: new Date(Date.now() - 10_000).toISOString(),
    ...overrides,
  } as unknown as Order;
}

const unpaidPayment = { method: "online", label: "Pay Online", status: "failed" };
const paidPayment = { method: "online", label: "Paid Online", status: "paid" };
/** Server-written till payment: no gateway channel, a human refund review row. */
const counterUpiPayment = {
  method: "upi",
  label: "Paid at counter",
  status: "completed",
  refundStatus: "PENDING_APPROVAL",
};
const counterUpiStamp = {
  receiptEvidence: {
    kind: "counter_upi",
    paise: 19900,
    stampedAtMs: 1763800000000,
    by: "server",
  },
  counterUpiCollectedPaise: 19900,
};

async function mount(element: React.ReactElement) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(element);
  });
  return {
    container,
    unmount: async () => {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    },
  };
}

describe("cancel honesty — grace card refund copy", () => {
  beforeEach(() => {
    vi.mocked(ordersService.cancelOrder).mockReset();
    vi.mocked(toast.success).mockReset();
    vi.mocked(toast.error).mockReset();
    vi.mocked(ordersService.cancelOrder).mockImplementation(async (id: string) => ({
      success: true,
      data: {
        ...buildOrder({ id, payment: paidPayment }),
        status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
      },
    }));
  });

  it("(a) unpaid PLACED order keeps today's copy and offers the cancel button", async () => {
    const { container, unmount } = await mount(
      <CancellationGraceCard order={buildOrder({ payment: unpaidPayment })} />,
    );

    expect(container.textContent).toContain(
      "Cancel free of charge before the kitchen starts grilling.",
    );
    expect(container.textContent).not.toMatch(/store confirm/i);
    expect(container.querySelector('[data-testid="cancel-order-button"]')).toBeTruthy();
    await unmount();
  });

  it("(b) paid CONFIRMED order names the store-confirmed refund, never unqualified free-of-charge", async () => {
    const { container, unmount } = await mount(
      <CancellationGraceCard
        order={buildOrder({
          payment: paidPayment,
          status: {
            code: "CONFIRMED",
            label: "Confirmed",
            kind: "upcoming",
            terminal: false,
          },
        })}
      />,
    );

    expect(container.querySelector('[data-testid="cancel-order-button"]')).toBeTruthy();
    expect(container.textContent).toMatch(/refunded once the store confirms/i);
    expect(container.textContent).not.toMatch(/free of charge/i);
    await unmount();
  });

  it("(c) a server refusal surfaces the server error verbatim and leaves the button usable", async () => {
    vi.mocked(ordersService.cancelOrder).mockResolvedValue({
      success: false,
      error: {
        code: "ORDER_NOT_CANCELLABLE",
        message: "This order can no longer be cancelled in the app - please contact the store.",
      },
    });
    const { container, unmount } = await mount(
      <CancellationGraceCard
        order={buildOrder({
          payment: paidPayment,
          status: {
            code: "CONFIRMED",
            label: "Confirmed",
            kind: "upcoming",
            terminal: false,
          },
        })}
      />,
    );

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="cancel-order-button"]')!.click();
    });
    // The button opens the shared confirm dialog — confirm there to reach
    // the service call.
    const dialog = document.body.querySelector('[role="dialog"]');
    const confirm = Array.from(dialog!.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Cancel order",
    );
    await act(async () => confirm!.click());
    await act(async () => {});

    const alert = container.querySelector('[data-testid="cancel-error"]');
    expect(alert?.textContent).toBe(
      "This order can no longer be cancelled in the app - please contact the store.",
    );
    const button = container.querySelector<HTMLButtonElement>(
      '[data-testid="cancel-order-button"]',
    )!;
    expect(button.disabled).toBe(false);
    expect(button.textContent).toContain("Cancel Order");
    await unmount();
  });

  it("(d) counter UPI names the store return, never a gateway refund", async () => {
    const order = buildOrder({ payment: counterUpiPayment, ...counterUpiStamp });
    vi.mocked(ordersService.cancelOrder).mockResolvedValue({
      success: true,
      data: {
        ...order,
        status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
      },
    });
    const { container, unmount } = await mount(<CancellationGraceCard order={order} />);

    expect(container.textContent).toContain(COUNTER_UPI_RETURN_PENDING_COPY);
    expect(container.textContent).not.toMatch(/free of charge/i);
    expect(container.querySelector('[data-testid="cancel-order-button"]')).toBeTruthy();

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="cancel-order-button"]')!.click();
    });
    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain(COUNTER_UPI_RETURN_PENDING_COPY);
    const confirm = Array.from(dialog!.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Cancel order",
    );
    await act(async () => confirm!.click());
    await act(async () => {});

    expect(toast.success).toHaveBeenCalledWith(COUNTER_UPI_CANCEL_PENDING_COPY);
    expect(container.textContent).not.toMatch(
      /refunded once the store confirms|original method|bank|card|upi app|₹/i,
    );
    await unmount();
  });

  it("(e) a paid online order without receipt evidence keeps the exact existing copy", async () => {
    const { container, unmount } = await mount(
      <CancellationGraceCard order={buildOrder({ payment: paidPayment })} />,
    );

    expect(container.textContent).toContain(
      "You can still cancel. Any payment will be refunded once the store confirms.",
    );
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="cancel-order-button"]')!.click();
    });
    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain(
      "Your payment will be refunded once the store confirms the cancellation.",
    );
    const confirm = Array.from(dialog!.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Cancel order",
    );
    await act(async () => confirm!.click());
    await act(async () => {});

    expect(toast.success).toHaveBeenCalledWith(
      "Order cancelled. Any payment will be refunded once the store confirms.",
    );
    await unmount();
  });
});
