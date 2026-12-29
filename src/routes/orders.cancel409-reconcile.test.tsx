/** @vitest-environment jsdom */
/**
 * Regressions for order cancellation 409 handling:
 *  1. `ordersService.cancelOrder` preserves the server's authored 409 reason
 *     (never the generic "store wasn't notified" line and never "HTTP 409"),
 *     marks `DISPATCH_BOOKING_IN_PROGRESS` retryable, and keeps other 409s
 *     non-retryable.
 *  2. `CancellationGraceCard` only runs a 1 Hz interval while the grace
 *     countdown is live — no timer on delivered/cancelled or expired cards,
 *     and an active timer is cleared when grace closes.
 *  3. `OrderDetailsPage` best-effort reloads order details after a failed
 *     cancel so a 409-refused order reconciles its state without losing the
 *     server's refusal message.
 */
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const h = vi.hoisted(() => ({
  authUser: null as { uid: string } | null,
  httpPost: vi.fn(),
  getDocs: vi.fn(),
  getOrder: vi.fn(),
  getTracking: vi.fn(),
  repoCancel: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));

vi.mock("firebase/app", () => ({ initializeApp: vi.fn(), getApps: vi.fn(() => []) }));
vi.mock("firebase/firestore", () => ({
  collection: vi.fn(),
  doc: vi.fn((...a: unknown[]) => a),
  getDoc: vi.fn(),
  getDocFromServer: vi.fn(),
  getDocs: h.getDocs,
  query: vi.fn(),
  where: vi.fn(),
  orderBy: vi.fn(),
  limit: vi.fn(),
  setDoc: vi.fn(),
  updateDoc: vi.fn(),
  deleteDoc: vi.fn(),
  onSnapshot: vi.fn(),
  Timestamp: { now: () => ({ toMillis: () => Date.now() }) },
}));

vi.mock("@/core/config/firebase", () => ({
  app: {},
  auth: {
    get currentUser() {
      return h.authUser;
    },
    authStateReady: async () => {},
  },
  db: {},
  isFirebaseConfigured: true,
  firestoreSettings: { ignoreUndefinedProperties: true },
  FirebaseConfigMissingKeysError: class extends Error {},
  initAppCheck: async () => {},
  getAppCheckToken: async () => null,
}));

vi.mock("@/core/logging/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("@/core/config/functionsBase", () => ({
  defaultFunctionsBase: () => "https://fn.test/api",
}));

vi.mock("@/core/network/httpClient", () => ({
  httpClient: { post: h.httpPost, get: vi.fn() },
}));

vi.mock("sonner", () => ({
  toast: { success: h.toastSuccess, error: h.toastError },
}));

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
  MapContainer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  TileLayer: () => null,
  Marker: () => null,
  Polyline: () => null,
  useMap: () => ({ setView: () => {}, fitBounds: () => {} }),
}));

vi.mock("@tanstack/react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-router")>();
  return {
    ...actual,
    useNavigate: () => vi.fn(),
    Link: ({
      to,
      children,
      search: _search,
      params: _params,
      ...rest
    }: {
      to: string;
      children?: React.ReactNode;
      search?: unknown;
      params?: unknown;
    }) => (
      <a href={String(to)} {...rest}>
        {children}
      </a>
    ),
    createFileRoute: (path: string) => (opts: Record<string, unknown>) => ({
      ...opts,
      options: opts,
      useParams: () => ({ orderId: "ord_details_1" }),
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
    getOrder: h.getOrder,
    getTracking: h.getTracking,
    cancelOrder: h.repoCancel,
    buildShareMessage: vi.fn(() => ""),
    buildTrackUrl: vi.fn(() => ""),
  },
}));

vi.mock("@/features/orders/hooks/useReorderItems", () => ({
  useReorderItems: () => ({
    reorder: vi.fn(async () => ({ success: false, addedCount: 0, outOfStockItems: [] })),
    isReordering: false,
    outOfStockModal: { isOpen: false, unavailableItems: [] },
    confirmReorderRemaining: vi.fn(),
    dismissOutOfStockModal: vi.fn(),
    pendingConfirmation: null,
    confirmPendingReorder: vi.fn(),
    cancelPendingReorder: vi.fn(),
  }),
}));

import { ordersService } from "@/features/orders/services/ordersService";
import { CancellationGraceCard } from "./orders.$orderId.track";
import { Route as DetailsRoute } from "./orders.$orderId.index";
import type { Order } from "@/features/orders/models";

const PLACED_META = {
  code: "PLACED",
  label: "Order placed",
  kind: "upcoming",
  terminal: false,
} as const;

function buildOrder(overrides: Record<string, unknown> = {}): Order {
  return {
    id: "ord_details_1",
    userId: "cust_a",
    customerId: "cust_a",
    shortCode: "BG-NEW1",
    status: { ...PLACED_META },
    fulfillment: "delivery",
    store: { id: "s1", name: "Burgonomics CG Road", phone: "07940000000", address: "Ahmedabad" },
    items: [{ id: "p1", name: "Smashed Burger", quantity: 1, unitPrice: 299, customizations: [] }],
    totals: { subtotal: 299, taxes: 0, deliveryFee: 0, grandTotal: 299 },
    payment: { method: "online", label: "Awaiting payment", status: "pending" },
    placedAt: new Date(Date.now() - 5_000).toISOString(),
    ...overrides,
  } as unknown as Order;
}

function snapshotFor(order: Order) {
  return {
    orderId: order.id,
    status: order.status,
    steps: [],
    refreshedAt: new Date().toISOString(),
  };
}

function snapshotOf(docs: Array<Record<string, unknown>>) {
  return {
    forEach: (cb: (d: { data: () => Record<string, unknown> }) => void) => {
      for (const d of docs) cb({ data: () => d });
    },
  };
}

describe("ordersService.cancelOrder 409 refusal mapping", () => {
  beforeEach(async () => {
    h.httpPost.mockReset();
    h.getDocs.mockReset();
    // Clear module-level per-account cache and seed a cancellable PLACED order.
    h.authUser = null;
    h.getDocs.mockImplementation(async () => snapshotOf([]));
    await ordersService.listOrders();
    h.authUser = { uid: "cust_a" };
    h.getDocs.mockImplementation(async () =>
      snapshotOf([
        {
          id: "ord_1",
          customerId: "cust_a",
          userId: "cust_a",
          status: { ...PLACED_META },
          fulfillment: "delivery",
          store: { id: "branch_01", name: "Test Outlet" },
          items: [],
          totals: { grandTotal: 500 },
          payment: { method: "online", status: "pending" },
          placedAt: new Date().toISOString(),
        },
      ]),
    );
    await ordersService.listOrders();
    h.getDocs.mockReset();
  });

  function httpError(status: number, data: unknown, code?: string) {
    return Object.assign(new Error(`HTTP ${status}`), {
      status,
      ...(code ? { code } : {}),
      response: { status, data },
    });
  }

  it("preserves the server's authored 409 message from { error, code } and is non-retryable", async () => {
    const serverMessage =
      "A delivery partner is already assigned — please contact the store to cancel this order.";
    h.httpPost.mockRejectedValueOnce(
      httpError(
        409,
        { error: serverMessage, code: "ORDER_NOT_CANCELLABLE" },
        "ORDER_NOT_CANCELLABLE",
      ),
    );

    const res = await ordersService.cancelOrder("ord_1");

    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error.code).toBe("ORDER_NOT_CANCELLABLE");
    expect(res.error.message).toBe(serverMessage);
    expect(res.error.retryable).toBe(false);
  });

  it("marks DISPATCH_BOOKING_IN_PROGRESS retryable and preserves its server reason", async () => {
    const serverMessage =
      "A delivery partner booking for this order is still being confirmed — please retry the cancellation in a few seconds or contact the store to cancel.";
    h.httpPost.mockRejectedValueOnce(
      httpError(
        409,
        { error: serverMessage, code: "DISPATCH_BOOKING_IN_PROGRESS" },
        "DISPATCH_BOOKING_IN_PROGRESS",
      ),
    );

    const res = await ordersService.cancelOrder("ord_1");

    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error.code).toBe("DISPATCH_BOOKING_IN_PROGRESS");
    expect(res.error.message).toBe(serverMessage);
    expect(res.error.retryable).toBe(true);
  });

  it("also accepts nested { error: { code, message } } bodies on 409", async () => {
    const serverMessage = "The store has already started preparing this order.";
    h.httpPost.mockRejectedValueOnce(
      httpError(409, {
        error: { code: "ORDER_NOT_CANCELLABLE", message: serverMessage },
      }),
    );

    const res = await ordersService.cancelOrder("ord_1");

    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error.code).toBe("ORDER_NOT_CANCELLABLE");
    expect(res.error.message).toBe(serverMessage);
    expect(res.error.retryable).toBe(false);
  });

  it("falls back to honest non-retryable copy (never 'HTTP 409') when a 409 has no body message", async () => {
    h.httpPost.mockRejectedValueOnce(httpError(409, null, "ORDER_NOT_CANCELLABLE"));
    const known = await ordersService.cancelOrder("ord_1");
    expect(known.success).toBe(false);
    if (!known.success) {
      expect(known.error.message).not.toContain("HTTP 409");
      expect(known.error.message).toBe(
        "This order can no longer be cancelled in the app - please contact the store.",
      );
      expect(known.error.retryable).toBe(false);
    }

    h.httpPost.mockRejectedValueOnce(httpError(409, {}));
    const unknown = await ordersService.cancelOrder("ord_1");
    expect(unknown.success).toBe(false);
    if (!unknown.success) {
      expect(unknown.error.message).toBe(
        "We couldn't cancel this order - the store wasn't notified. Please call the store.",
      );
      expect(unknown.error.retryable).toBe(false);
    }
  });

  it("does NOT echo arbitrary server error text on 5xx and keeps 5xx retryable", async () => {
    h.httpPost.mockRejectedValueOnce(
      httpError(500, { error: "internal firestore stack detail", code: "INTERNAL" }),
    );
    const res = await ordersService.cancelOrder("ord_1");
    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error.message).not.toContain("stack detail");
    expect(res.error.retryable).toBe(true);
  });
});

describe("CancellationGraceCard countdown timer lifecycle", () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = "";
  });

  async function mountCard(order: Order) {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<CancellationGraceCard order={order} />);
    });
    return {
      container,
      update: async (next: Order) => {
        await act(async () => {
          root.render(<CancellationGraceCard order={next} />);
        });
      },
      unmount: async () => {
        await act(async () => root.unmount());
        container.remove();
      },
    };
  }

  it("creates NO 1 Hz timer for delivered or cancelled orders that render nothing", async () => {
    vi.useFakeTimers();
    for (const [code, kind] of [
      ["DELIVERED", "completed"],
      ["CANCELLED", "cancelled"],
    ] as const) {
      const { container, unmount } = await mountCard(
        buildOrder({
          status: { code, label: code, kind, terminal: true },
          placedAt: new Date(Date.now() - 10_000).toISOString(),
        }),
      );
      expect(container.innerHTML).toBe("");
      expect(vi.getTimerCount()).toBe(0);
      await unmount();
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it("creates NO timer on the static grace-expired call-store card, and starts one only in grace", async () => {
    vi.useFakeTimers();
    const expired = await mountCard(
      buildOrder({ placedAt: new Date(Date.now() - 120_000).toISOString() }),
    );
    expect(expired.container.querySelector('[data-testid="grace-expired-card"]')).not.toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    await expired.unmount();

    const live = await mountCard(buildOrder());
    expect(live.container.querySelector('[data-testid="cancellation-grace-card"]')).not.toBeNull();
    expect(vi.getTimerCount()).toBe(1);

    // Once the order transitions to delivered, the effect cleanup clears the
    // interval and the card returns null (still no conditional hook calls).
    await live.update(
      buildOrder({
        status: { code: "DELIVERED", label: "Delivered", kind: "completed", terminal: true },
      }),
    );
    expect(live.container.innerHTML).toBe("");
    expect(vi.getTimerCount()).toBe(0);
    await live.unmount();
  });
});

describe("OrderDetailsPage cancel failure reconciliation", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("reloads order details after a 409 cancel refusal while keeping the server message visible", async () => {
    const initialOrder = buildOrder();
    const reconciledOrder = buildOrder({
      status: { code: "CONFIRMED", label: "Confirmed", kind: "upcoming", terminal: false },
    });
    const refusal =
      "A delivery partner booking for this order is still being confirmed — please retry the cancellation in a few seconds or contact the store to cancel.";

    h.getTracking.mockReset();
    h.getOrder.mockReset();
    h.repoCancel.mockReset();
    h.toastError.mockReset();
    h.toastSuccess.mockReset();

    h.getTracking.mockImplementation(async () => ({
      success: true,
      data: snapshotFor(h.getOrder.mock.calls.length > 1 ? reconciledOrder : initialOrder),
    }));
    h.getOrder.mockResolvedValueOnce({ success: true, data: initialOrder });
    h.getOrder.mockResolvedValue({ success: true, data: reconciledOrder });
    h.repoCancel.mockResolvedValueOnce({
      success: false,
      error: { code: "DISPATCH_BOOKING_IN_PROGRESS", message: refusal, retryable: true },
    });

    const Page = (DetailsRoute as unknown as { options: { component: React.ComponentType } })
      .options.component;
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<Page />);
    });
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(container.textContent).toContain("Burgonomics CG Road");
    expect(h.getOrder).toHaveBeenCalledTimes(1);

    const opener = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Cancel order",
    )!;
    expect(opener).toBeTruthy();
    await act(async () => opener.click());

    const dialog = document.body.querySelector('[role="dialog"]')!;
    const confirm = [...dialog.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Cancel order",
    )!;
    expect(confirm).toBeTruthy();
    await act(async () => confirm.click());
    // Let the best-effort loadDetails({ silent: true }) chain finish.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

    expect(h.repoCancel).toHaveBeenCalledTimes(1);
    expect(h.getOrder.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(h.getTracking.mock.calls.length).toBeGreaterThanOrEqual(2);
    const alert = container.querySelector('[data-testid="cancel-error"][role="alert"]');
    expect(alert?.textContent).toBe(refusal);
    // Silent reload never blanked the page back to the skeleton.
    expect(container.textContent).toContain("Burgonomics CG Road");

    await act(async () => root.unmount());
    container.remove();
  });
});
