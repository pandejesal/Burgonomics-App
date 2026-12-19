/** @vitest-environment jsdom */
/**
 * W16-R1 F06: this file used to assert literals on local fixtures (it only
 * imported the `Order` TYPE), so no production change could ever break it.
 *
 * Rewritten to mount the REAL order-history page with the REAL
 * OrderHistoryCard; only the order repository is faked. It now fails if the
 * page stops rendering rows or the card stops distinguishing an active order
 * (Track) from a terminal one (Reorder + rating prompt).
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({ listOrders: vi.fn() }));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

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
    // Standalone mount: the route object normally reads params from the
    // router context, which does not exist outside a <RouterProvider>.
    createFileRoute: (path: string) => (opts: any) => ({
      ...opts,
      options: opts,
      useParams: () => ({}),
      useSearch: () => ({}),
      _$path: path,
    }),
  };
});

vi.mock("@/shared/layouts/AppShell", () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => <main>{children}</main>,
}));

vi.mock("@/features/auth/components/ProtectedRoute", () => ({
  ProtectedRoute: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock("@/core/state/appConfigStore", () => ({
  selectObservedOffline: () => false,
  useAppConfig: (selector: (s: { isOnline: boolean; reconnectEpoch: number }) => unknown) =>
    selector({ isOnline: true, reconnectEpoch: 0 }),
}));

vi.mock("@/shared/hooks/useHydrated", () => ({ useHydrated: () => true }));

// The reorder hook reaches the live menu/cart services on interaction only;
// this suite pins page + card rendering, so it is stubbed like the card suite.
vi.mock("@/features/orders/hooks/useReorderItems", () => ({
  useReorderItems: () => ({
    reorder: vi.fn(),
    isReordering: false,
    outOfStockModal: { isOpen: false },
    confirmReorderRemaining: vi.fn(),
    dismissOutOfStockModal: vi.fn(),
    pendingConfirmation: null,
    confirmPendingReorder: vi.fn(),
    cancelPendingReorder: vi.fn(),
  }),
}));

vi.mock("@/features/orders/repositories/OrderRepository", () => ({
  orderRepository: { listOrders: fixture.listOrders },
}));

import { Route } from "./orders.index";
import type { Order } from "@/features/orders";

const Page = (Route as unknown as { options: { component: React.ComponentType } }).options
  .component;

function makeOrder(overrides: Record<string, unknown>): Order {
  return {
    id: "ord_w16",
    shortCode: "BG-W16",
    fulfillment: "delivery",
    store: { id: "s1", name: "Vesu Outlet", address: "", area: "", city: "", phone: "" },
    items: [{ lineId: "l1", name: "Burger", quantity: 1, unitPrice: 199 }],
    totals: { subtotal: 199, taxes: 10, deliveryFee: 0, grandTotal: 209 },
    payment: { method: "online", label: "UPI", status: "paid" },
    placedAt: new Date().toISOString(),
    ...overrides,
  } as unknown as Order;
}

const activeOrder = makeOrder({
  id: "ord_active",
  shortCode: "BG-ACTIVE",
  status: {
    code: "OUT_FOR_DELIVERY",
    label: "Out for delivery",
    kind: "in_progress",
    terminal: false,
  },
});
const terminalOrder = makeOrder({
  id: "ord_terminal",
  shortCode: "BG-DONE",
  status: { code: "DELIVERED", label: "Delivered", kind: "completed", terminal: true },
});

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  fixture.listOrders.mockResolvedValue({
    success: true,
    data: {
      items: [activeOrder, terminalOrder],
      page: 1,
      pageSize: 10,
      total: 2,
      hasMore: false,
    },
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

async function mount() {
  await act(async () => root.render(<Page />));
  await act(async () => {});
}

function buttonByText(label: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll("button")].find((button) =>
    button.textContent?.trim().startsWith(label),
  ) as HTMLButtonElement | undefined;
}

describe("order history page with real order cards", () => {
  it("renders each order and distinguishes active from terminal ones", async () => {
    await mount();

    expect(fixture.listOrders).toHaveBeenCalledWith(
      expect.objectContaining({ bucket: "ongoing", page: 1 }),
    );
    const text = container.textContent ?? "";
    expect(text).toContain("#BG-ACTIVE");
    expect(text).toContain("#BG-DONE");

    // Active order: track CTA. Terminal order: reorder + rating prompt.
    expect(buttonByText("Track")).toBeDefined();
    expect(buttonByText("Reorder")).toBeDefined();
    expect(text).toContain("How was your meal?");
  });

  it("switches the requested bucket when the customer taps a tab", async () => {
    await mount();

    const past = [...container.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Past Feasts",
    );
    expect(past).toBeDefined();
    await act(async () => past?.click());
    await act(async () => {});

    expect(fixture.listOrders).toHaveBeenLastCalledWith(
      expect.objectContaining({ bucket: "past" }),
    );
  });
});
