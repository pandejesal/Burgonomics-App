/** @vitest-environment jsdom */
/**
 * W22-R1-F02 — the details header formatted `placedAt` through
 * `new Date(iso).toLocaleString()`, which renders the literal "Invalid Date"
 * (it does not throw) for an unparsable value, and hydrated legacy docs can
 * omit `placedAt` entirely (orderFromFirestore drops an unparsable one).
 * The header must fail closed instead, and keep valid ISO formatting intact.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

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
      useParams: () => ({ orderId: "ord_placed_1" }),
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
    buildTrackUrl: vi.fn(() => "https://example.test/track/ord_placed_1"),
    getOrderForReceipt: vi.fn(async () => null),
    cancelOrder: vi.fn(),
  },
}));

vi.mock("@/features/orders/hooks/useReorderItems", () => ({
  useReorderItems: () => ({
    reorder: vi.fn(),
    isReordering: false,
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
    id: "ord_placed_1",
    shortCode: "BG-PLACED",
    status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
    fulfillment: "delivery",
    store: { id: "s1", name: "Burgonomics CG Road", address: "Ahmedabad" },
    items: [],
    totals: { subtotal: 0, taxes: 0, deliveryFee: 0, grandTotal: 0 },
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

describe("OrderDetailsPage — placedAt header", () => {
  beforeEach(() => {
    vi.mocked(orderRepository.getOrder).mockReset();
    vi.mocked(orderRepository.getTracking).mockReset();
    vi.mocked(orderRepository.getTracking).mockResolvedValue({
      success: true,
      data: {
        orderId: "ord_placed_1",
        status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
        steps: [],
        refreshedAt: new Date().toISOString(),
      },
    } as any);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ["missing", undefined],
    ["unparsable", "not-a-date"],
  ])("never renders Invalid Date when placedAt is %s", async (_case, placedAt) => {
    vi.mocked(orderRepository.getOrder).mockResolvedValue({
      success: true,
      data: buildOrder({ placedAt }),
    } as any);
    const { container, unmount } = await mount();
    const text = container.textContent ?? "";
    expect(text).toContain("BG-PLACED");
    expect(text).not.toContain("Invalid Date");
    // No dangling "BG-PLACED · " separator when there is no date to show.
    expect(text).not.toContain("BG-PLACED ·");
    await unmount();
  });

  it("keeps the formatted date for a valid ISO timestamp", async () => {
    const placedAt = "2026-12-01T10:30:00.000Z";
    vi.mocked(orderRepository.getOrder).mockResolvedValue({
      success: true,
      data: buildOrder({ placedAt }),
    } as any);
    const { container, unmount } = await mount();
    const expected = new Date(placedAt).toLocaleString([], {
      day: "numeric",
      month: "short",
      hour: "numeric",
      minute: "2-digit",
    });
    expect(container.textContent).toContain(`BG-PLACED · ${expected}`);
    await unmount();
  });
});
