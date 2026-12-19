/** @vitest-environment jsdom */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const reorderState = vi.hoisted(() => ({ isReordering: false, reorder: vi.fn() }));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

vi.mock("@/core/config/firebase", () => ({
  app: {},
  auth: {},
  db: {},
  isFirebaseConfigured: true,
  firestoreSettings: { ignoreUndefinedProperties: true },
  FirebaseConfigMissingKeysError: class extends Error {},
  initAppCheck: async () => {},
  getAppCheckToken: async () => null,
}));

vi.mock("@tanstack/react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-router")>();
  return {
    ...actual,
    useNavigate: () => vi.fn(),
    Link: ({ to, children, ...rest }: any) => (
      <a href={String(to)} {...rest}>
        {children}
      </a>
    ),
    createFileRoute: (path: string) => (opts: any) => ({
      ...opts,
      options: opts,
      useParams: () => ({ orderId: "ord_edge_1" }),
      useSearch: () => ({}),
      useNavigate: () => vi.fn(),
      _$path: path,
    }),
  };
});

vi.mock("@/features/auth/components/ProtectedRoute", () => ({
  ProtectedRoute: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock("@/shared/layouts/AppShell", () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock("@/features/orders/repositories/OrderRepository", () => ({
  orderRepository: {
    getOrder: vi.fn(),
    getTracking: vi.fn(),
    buildShareMessage: vi.fn(),
    buildTrackUrl: vi.fn(() => "https://example.test/track/ord_edge_1"),
    getOrderForReceipt: vi.fn(async () => null),
    cancelOrder: vi.fn(),
  },
}));

vi.mock("@/features/orders/hooks/useReorderItems", () => ({
  useReorderItems: () => ({
    reorder: reorderState.reorder,
    isReordering: reorderState.isReordering,
    outOfStockModal: { isOpen: false, unavailableItems: [] },
    confirmReorderRemaining: vi.fn(),
    dismissOutOfStockModal: vi.fn(),
    pendingConfirmation: null,
    confirmPendingReorder: vi.fn(),
    cancelPendingReorder: vi.fn(),
  }),
}));

import { orderRepository } from "@/features/orders/repositories/OrderRepository";
import { Route } from "./orders.$orderId.index";
import type { Order } from "@/features/orders";

const buildOrder = (overrides: Record<string, unknown> = {}) =>
  ({
    id: "ord_edge_1",
    shortCode: "BG-EDGE1",
    status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
    fulfillment: "delivery",
    store: { id: "s1", name: "Burgonomics CG Road", address: "Ahmedabad" },
    items: [
      {
        id: "p1",
        lineId: "l1",
        name: "Smashed Burger",
        quantity: 1,
        unitPrice: 299,
        customizations: [],
      },
    ],
    totals: { subtotal: 299, taxes: 0, deliveryFee: 0, grandTotal: 299 },
    payment: { method: "online", label: "Paid Online", status: "paid" },
    placedAt: new Date().toISOString(),
    ...overrides,
  }) as unknown as Order;

const Page = (Route as unknown as { options: { component: React.ComponentType } }).options
  .component;

async function mount() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<Page />);
  });
  await act(async () => {
    await Promise.resolve();
  });
  return {
    container,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

function reorderButton(container: HTMLElement): HTMLButtonElement {
  const btn = [...container.querySelectorAll("button")].find((b) =>
    b.textContent?.includes("Reorder"),
  );
  if (!btn) throw new Error("Reorder button not found");
  return btn as HTMLButtonElement;
}

describe("OrderDetailsPage — missing items & reorder busy state", () => {
  beforeEach(() => {
    reorderState.isReordering = false;
    reorderState.reorder.mockReset();
    reorderState.reorder.mockResolvedValue({ success: true, addedCount: 1, outOfStockItems: [] });
    vi.mocked(orderRepository.getOrder).mockReset();
    vi.mocked(orderRepository.getTracking).mockReset();
    vi.mocked(orderRepository.getTracking).mockResolvedValue({
      success: true,
      data: {
        orderId: "ord_edge_1",
        status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
        steps: [],
        refreshedAt: new Date().toISOString(),
      },
    } as any);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it.each([undefined, []])(
    "renders an honest empty-items state and disables Reorder when items is %s",
    async (items) => {
      vi.mocked(orderRepository.getOrder).mockResolvedValue({
        success: true,
        data: buildOrder({ items }),
      } as any);
      const { container, unmount } = await mount();
      expect(container.textContent).toContain("BG-EDGE1");
      expect(container.textContent).toContain("No item details are available for this order.");
      expect(reorderButton(container).disabled).toBe(true);
      await unmount();
    },
  );

  it("disables Reorder and exposes busy state while a reorder is in flight", async () => {
    reorderState.isReordering = true;
    vi.mocked(orderRepository.getOrder).mockResolvedValue({
      success: true,
      data: buildOrder(),
    } as any);
    const { container, unmount } = await mount();
    expect(container.textContent).toContain("Smashed Burger");
    const btn = reorderButton(container);
    expect(btn.disabled).toBe(true);
    expect(btn.getAttribute("aria-busy")).toBe("true");
    await act(async () => {
      btn.click();
    });
    expect(reorderState.reorder).not.toHaveBeenCalled();
    await unmount();
  });

  it("leaves Reorder enabled for a normal order when idle", async () => {
    vi.mocked(orderRepository.getOrder).mockResolvedValue({
      success: true,
      data: buildOrder(),
    } as any);
    const { container, unmount } = await mount();
    expect(container.textContent).toContain("Smashed Burger");
    expect(reorderButton(container).disabled).toBe(false);
    await unmount();
  });

  it("renders an honest unavailable bill breakdown instead of crashing when totals is missing", async () => {
    // W17-R1-F01: a legacy order without totals used to take the route down
    // inside OrderPriceSummary. Header, items and payment must still render.
    vi.mocked(orderRepository.getOrder).mockResolvedValue({
      success: true,
      data: buildOrder({ totals: undefined }),
    } as any);
    const { container, unmount } = await mount();
    const text = container.textContent ?? "";
    expect(text).toContain("BG-EDGE1");
    expect(text).toContain("Smashed Burger");
    expect(text).toContain("Paid Online · Paid");
    expect(text).toContain("The bill breakdown isn't available for this order");
    await unmount();
  });

  it("renders the catalog label for a paid order with a legacy flat-string status", async () => {
    // W17-R1-F04: displayOrderStatus used to return the raw string for a paid
    // order whose flat status was not a completed terminal, so the badge read
    // `.label` off a string and showed the unknown fallback.
    vi.mocked(orderRepository.getOrder).mockResolvedValue({
      success: true,
      data: buildOrder({
        status: "PREPARING",
        payment: { method: "online", label: "Paid Online", status: "paid" },
      }),
    } as any);
    const { container, unmount } = await mount();
    expect(container.textContent).toContain("Preparing your order");
    expect(container.textContent).not.toContain("Update in progress");
    await unmount();
  });

  // W18-R1-F01: the payment line read only the nested `payment.status`, so a
  // webhook-paid order whose nested block still said "pending" rendered
  // "Awaiting Payment" over real money.
  it("renders Paid when the top-level paymentStatus is paid but the nested block says pending", async () => {
    vi.mocked(orderRepository.getOrder).mockResolvedValue({
      success: true,
      data: buildOrder({
        payment: { method: "online", label: "UPI", status: "pending" },
        paymentStatus: "completed",
      }),
    } as any);
    const { container, unmount } = await mount();
    expect(container.textContent).toContain("UPI · Paid");
    expect(container.textContent).not.toContain("Awaiting Payment");
    await unmount();
  });

  it("keeps the unpaid notice and awaiting copy for a genuinely unpaid order", async () => {
    vi.mocked(orderRepository.getOrder).mockResolvedValue({
      success: true,
      data: buildOrder({
        payment: { method: "online", label: "UPI", status: "pending" },
      }),
    } as any);
    const { container, unmount } = await mount();
    expect(container.textContent).toContain("UPI · Awaiting Payment");
    expect(container.querySelector('[data-testid="unpaid-order-notice"]')).not.toBeNull();
    await unmount();
  });

  it.each([
    ["CASH_PENDING", "Cash Pending"],
    ["PAY_AT_STORE", "Pay at Store"],
  ])("keeps the %s tender label unchanged", async (status, label) => {
    vi.mocked(orderRepository.getOrder).mockResolvedValue({
      success: true,
      data: buildOrder({
        payment: { method: "cod", label: "Cash", status },
      }),
    } as any);
    const { container, unmount } = await mount();
    expect(container.textContent).toContain(`Cash · ${label}`);
    await unmount();
  });

  // W18-R1-F02: a flat-string REFUNDED order used to be painted as a completed
  // (green) status by a local map, against the catalog's cancelled terminal.
  it("renders a refunded flat-string order with the cancelled/error badge, not success", async () => {
    vi.mocked(orderRepository.getOrder).mockResolvedValue({
      success: true,
      data: buildOrder({
        status: "REFUNDED",
        payment: { method: "online", label: "UPI", status: "paid" },
      }),
    } as any);
    const { container, unmount } = await mount();
    const badge = [...container.querySelectorAll("span")].find(
      (element) => element.textContent === "Refunded",
    );
    expect(badge).toBeTruthy();
    expect(badge!.className).toContain("bg-error");
    expect(badge!.className).not.toContain("bg-success");
    await unmount();
  });
});
