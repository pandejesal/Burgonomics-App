/** @vitest-environment jsdom */
/**
 * Track-page receipt: header, item rows, breakdown and bottom line must all
 * come from the SAME `resolveReceiptMoney` shape the invoice download uses.
 *
 * The header used to print `totals.grandTotal` and the rows printed float
 * `unitPrice × quantity` with no discount rows, so the rows never summed to
 * the total and a cancelled order still showed its fees and total.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({
  order: null as unknown as Record<string, unknown>,
  cache: new Map<string, unknown>(),
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (opts: Record<string, unknown>) => ({
    ...opts,
    options: opts,
    useParams: () => ({ orderId: "ord_receipt_1" }),
    useNavigate: () => vi.fn(),
  }),
  useNavigate: () => vi.fn(),
  Link: ({ to, children, ...rest }: any) => (
    <a href={String(to)} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock("@/features/auth/components/ProtectedRoute", () => ({
  ProtectedRoute: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock("@/shared/layouts/AppShell", () => ({
  AppShell: ({
    children,
    rightSlot,
  }: {
    children: React.ReactNode;
    rightSlot?: React.ReactNode;
  }) => (
    <div>
      {rightSlot}
      {children}
    </div>
  ),
}));

vi.mock("@/shared/hooks/useHydrated", () => ({ useHydrated: () => true }));

vi.mock("@/core/services/haptics", () => ({
  HapticService: { impact: vi.fn(), selection: vi.fn() },
}));

vi.mock("@/features/orders/services/ordersService", () => ({
  ordersService: { cancelOrder: vi.fn() },
}));

vi.mock("@/features/orders", () => ({
  orderRepository: {
    getOrder: vi.fn(async () => ({ success: true, data: fixture.order })),
  },
  useOrdersStore: (selector: (state: unknown) => unknown) => selector({ orders: fixture.cache }),
  selectOrderById: (id: string) => (state: { orders: Map<string, unknown> }) =>
    state.orders.get(id) ?? null,
  useOrderTracking: () => ({
    snapshot: null,
    status: "idle",
    refresh: vi.fn(),
    error: null,
  }),
}));

vi.mock("@/features/tracking", () => ({
  DeliveryStepTracker: () => null,
  LiveOrderMap: () => null,
  RiderContactCard: () => null,
  usePorterLiveTracking: () => ({
    storeLocation: null,
    dropLocation: null,
    riderLocation: null,
    riderName: null,
    isTakeawayOrDineIn: false,
  }),
}));

import { Route } from "./orders.$orderId.track";
import { orderRepository } from "@/features/orders";

const buildOrder = (overrides: Record<string, unknown> = {}) =>
  ({
    id: "ord_receipt_1",
    shortCode: "BG-RCPT1",
    status: { code: "DELIVERED", label: "Delivered", kind: "completed", terminal: true },
    fulfillment: "delivery",
    store: { id: "s1", name: "Burgonomics CG Road", phone: "+91 98250 88991" },
    items: [{ name: "Hero Burger", quantity: 1, unitPrice: 199 }],
    totals: { subtotal: 199, taxes: 10, grandTotal: 199 },
    payment: { method: "online", label: "Paid Online", status: "paid" },
    placedAt: new Date("2026-10-20T10:00:00Z").toISOString(),
    ...overrides,
  }) as unknown as Record<string, unknown>;

const Page = (Route as unknown as { options: { component: React.ComponentType } }).options
  .component;

const parseAmount = (text: string | null): number => Number((text ?? "").replace(/[^\d.-]/g, ""));

async function mount() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<Page />);
  });
  const toggle = Array.from(container.querySelectorAll("button")).find((b) =>
    (b.textContent ?? "").includes("View Order Receipt"),
  );
  if (toggle) {
    await act(async () => {
      toggle.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
  }
  return {
    container,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

describe("track receipt renders the invoice's receiptMoney shape", () => {
  beforeEach(() => {
    fixture.cache.clear();
    vi.clearAllMocks();
    fixture.order = buildOrder();
  });

  it("discounted order: header, item rows and breakdown reconcile to the total", async () => {
    fixture.order = buildOrder({
      items: [
        { name: "Hero Burger", quantity: 1, unitPrice: 200 },
        { name: "Fries", quantity: 2, unitPrice: 50 },
      ],
      pricing: {
        foodSubtotal: 300,
        discount: 20,
        packagingFee: 10,
        deliveryFee: 30,
        gst: 15,
        grandTotal: 320,
      },
      couponCode: "SAVE20",
      payment: {
        method: "online",
        label: "Paid Online",
        status: "paid",
        capturedAmountPaise: 32000,
      },
      receiptEvidence: { kind: "capture", paise: 32000, stampedAtMs: Date.now(), by: "server" },
    });

    const { container, unmount } = await mount();
    const text = container.textContent ?? "";

    // Header uses the same resolved total, not totals.grandTotal.
    expect(text).toContain("2 Items");
    expect(text).toContain("₹320.00");
    // Item rows come from verified paise, never float multiplication.
    expect(text).toContain("1x Hero Burger");
    expect(text).toContain("₹200.00");
    expect(text).toContain("2x Fries");
    expect(text).toContain("₹100.00");
    // Discounts are rows, not silently folded into the total.
    expect(text).toContain("Coupon discount (SAVE20)");
    expect(text).toContain("-₹20.00");
    expect(text).toContain("Packaging Fee");
    expect(text).toContain("Delivery Fee");

    const breakdown = container.querySelector('[data-testid="receipt-breakdown"]')!;
    const total = parseAmount(
      container.querySelector('[data-testid="receipt-total-amount"]')!.textContent,
    );
    expect(total).toBe(320);
    const additiveRows = Array.from(breakdown.children).filter(
      (el) =>
        !el.querySelector('[data-testid="receipt-total-amount"]') &&
        el.getAttribute("data-informational") !== "true",
    );
    const rowSum = additiveRows.reduce(
      (sum, el) => sum + parseAmount(el.querySelector("span.tabular-nums")?.textContent ?? null),
      0,
    );
    expect(rowSum).toBe(total);

    await unmount();
  });

  it("missing totals: header and bottom line say unavailable, never ₹0.00", async () => {
    // W27-R1: totals-less legacy orders fabricated a reconciling ₹0.00.
    fixture.order = buildOrder({ totals: undefined });

    const { container, unmount } = await mount();
    const text = container.textContent ?? "";

    expect(text).toContain("Total unavailable");
    expect(text).not.toMatch(/₹\s?0\.00/);
    const totalAmount = container.querySelector('[data-testid="receipt-total-amount"]');
    expect(totalAmount?.textContent).toBe("—");
    expect(totalAmount?.className).not.toContain("text-success");

    await unmount();
  });

  it("cancelled order: no fees, no stale total, no paid claim", async () => {
    fixture.order = buildOrder({
      status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
      totals: { subtotal: 199, taxes: 10, deliveryFee: 40, grandTotal: 249 },
      payment: { method: "online", label: "Paid Online", status: "paid" },
    });

    const { container, unmount } = await mount();
    const text = container.textContent ?? "";

    // Header never repeats the display total a cancelled order must not claim.
    expect(text).toContain("Order Cancelled");
    expect(text).not.toContain("₹249.00");
    // No fee rows for an order that was cancelled.
    expect(text).not.toContain("Delivery Fee");
    expect(text).not.toContain("Incl. GST");

    const totalAmount = container.querySelector('[data-testid="receipt-total-amount"]');
    expect(totalAmount?.textContent).toBe("—");
    expect(totalAmount?.className).not.toContain("text-success");

    await unmount();
  });

  it("shows a notice instead of silently dropping the timeline when a cached order cannot be re-read", async () => {
    fixture.cache.set("ord_receipt_1", buildOrder());
    vi.mocked(orderRepository.getOrder).mockResolvedValueOnce({
      success: false,
      error: { code: "NETWORK", message: "Backend unreachable." },
    } as never);

    const { container, unmount } = await mount();

    // The cached order is still honest to show…
    expect(container.textContent).toContain("Hero Burger");
    expect(container.textContent).not.toContain("Order not found");
    // …but the failed read is not silent.
    const notice = container.querySelector('[data-testid="order-refresh-notice"]');
    expect(notice).not.toBeNull();
    expect(notice!.textContent).toContain("Retry");

    await unmount();
  });
});
