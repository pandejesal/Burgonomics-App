/** @vitest-environment jsdom */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";

// React act() needs this flag outside of Jest.
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

// Test-only: importing the checkout barrel reaches QuickAuthSheet -> the
// loyalty store -> "@/core/config/firebase", whose module body calls
// initializeApp()/initializeFirestore(). A live Firestore client then resolves
// the real backend host from a gRPC backoff timer while this file is still
// running, which the hermetic egress guard correctly refuses. Stubbing the
// config module keeps this test's graph inert; nothing here asserts on Firebase.
// The mock mirrors every export of the module so no consumer sees a new hole.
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

// The route mounts standalone here; TanStack's Link/useNavigate dereference
// the router, so stub them with inert implementations.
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
      useParams: () => ({ orderId: "ord_hook_1" }),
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
    buildTrackUrl: vi.fn(),
    cancelOrder: vi.fn(),
  },
}));

vi.mock("@/features/orders/hooks/useReorderItems", () => ({
  useReorderItems: () => ({
    reorder: vi.fn(async () => ({ success: false, addedCount: 0, outOfStockItems: [] })),
    outOfStockModal: { isOpen: true, unavailableItems: ["Burger"] },
    confirmReorderRemaining: vi.fn(),
    dismissOutOfStockModal: vi.fn(),
  }),
}));

import { orderRepository } from "@/features/orders/repositories/OrderRepository";
import { Route } from "./orders.$orderId.index";
import type { Order } from "@/features/orders";

const buildOrder = (overrides: Record<string, unknown> = {}) =>
  ({
    id: "ord_hook_1",
    shortCode: "BG-HOOK1",
    status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
    fulfillment: "delivery",
    store: { id: "s1", name: "Burgonomics CG Road", address: "Ahmedabad" },
    items: [{ id: "p1", name: "Smashed Burger", quantity: 1, unitPrice: 299, customizations: [] }],
    totals: { subtotal: 299, taxes: 0, deliveryFee: 0, grandTotal: 299 },
    payment: { method: "online", label: "Paid Online", status: "paid" },
    placedAt: new Date().toISOString(),
    ...overrides,
  }) as unknown as Order;

/**
 * Regression: useReorderItems() used to be called AFTER the early returns
 * (`!hydrated || loading`, `loadError`, `!order`), so the hook count flipped
 * the moment loaded data first rendered the full page — React #310 crash on
 * every order-details visit. The hook must be hoisted above the first return.
 */
describe("OrderDetailsPage — hook order (P1-1)", () => {
  beforeEach(() => {
    vi.mocked(orderRepository.getOrder).mockReset();
    vi.mocked(orderRepository.getTracking).mockReset();
    vi.mocked(orderRepository.getOrder).mockResolvedValue({
      success: true,
      data: buildOrder(),
    } as any);
    vi.mocked(orderRepository.getTracking).mockResolvedValue({
      success: true,
      data: {
        orderId: "ord_hook_1",
        status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
        steps: [],
        refreshedAt: new Date().toISOString(),
      },
    } as any);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  const Page = (Route as unknown as { options: { component: React.ComponentType } }).options
    .component;

  async function mount() {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    // First render lands on the skeleton (hydrated=false → loading=true),
    // which is exactly the path that used to render FEWER hooks.
    await act(async () => {
      root.render(<Page />);
    });
    // Let useHydrated + the load effect settle so the page re-renders with
    // the loaded order (the render that used to blow up).
    await act(async () => {
      await Promise.resolve();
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

  it("renders a current store snapshot unchanged", async () => {
    const { container, unmount } = await mount();
    expect(container.textContent).toContain("Burgonomics CG Road");
    expect(container.textContent).toContain("Ahmedabad");
    expect(container.textContent).not.toContain("Restaurant details unavailable");
    await unmount();
  });

  it("renders a legacy order with no store snapshot instead of crashing", async () => {
    vi.mocked(orderRepository.getOrder).mockResolvedValue({
      success: true,
      data: buildOrder({ store: undefined }),
    } as any);
    const { container, unmount } = await mount();
    expect(container.textContent).toContain("BG-HOOK1");
    expect(container.textContent).toContain("Smashed Burger");
    expect(container.textContent).toContain("Restaurant details unavailable");
    expect(container.textContent).not.toContain("undefined");
    await unmount();
  });

  it("renders the out-of-stock reorder modal for this consumer", async () => {
    const { container, unmount } = await mount();
    expect(container.textContent).toContain("Some items can't be reordered");
    expect(container.textContent).toContain("Burger");
    await unmount();
  });

  it("labels a zero-payable pending order as no payment due, not awaiting payment", async () => {
    vi.mocked(orderRepository.getOrder).mockResolvedValue({
      success: true,
      data: buildOrder({
        payment: { method: "online", label: "Free order — no payment due", status: "pending" },
        totals: { subtotal: 150, taxes: 0, deliveryFee: 0, grandTotal: 0 },
        tipAmount: 0,
        loyaltyPointsRedeemed: 0,
      }),
    } as any);
    const { container, unmount } = await mount();
    expect(container.textContent).toContain("No payment due");
    expect(container.textContent).not.toContain("Awaiting Payment");
    // W19-R1 F06: a zero-payable order has nothing to pay (the gateway
    // refuses amount <= 0), so the unpaid notice and pay CTA are dead ends.
    expect(container.textContent).not.toContain("Complete payment");
    expect(container.querySelector('[data-testid="unpaid-order-notice"]')).toBeNull();
    expect(container.querySelector('[data-testid="zero-payable-order-notice"]')).not.toBeNull();
    // The cancel path is still offered.
    expect(container.textContent).toContain("Cancel order");
    await unmount();
  });

  it("keeps the unpaid notice and Complete payment for a nonzero unpaid order", async () => {
    vi.mocked(orderRepository.getOrder).mockResolvedValue({
      success: true,
      data: buildOrder({
        payment: { method: "online", label: "UPI", status: "pending" },
        totals: { subtotal: 299, taxes: 0, deliveryFee: 0, grandTotal: 299 },
      }),
    } as any);
    const { container, unmount } = await mount();
    expect(container.textContent).toContain("Awaiting Payment");
    expect(container.textContent).toContain("Complete payment");
    expect(container.querySelector('[data-testid="unpaid-order-notice"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="zero-payable-order-notice"]')).toBeNull();
    await unmount();
  });

  it("never reads a negative total as no payment due", async () => {
    // An unusable total must not be clamped into a PROVEN zero: the customer
    // would be told nothing is due for an order that cannot be settled.
    vi.mocked(orderRepository.getOrder).mockResolvedValue({
      success: true,
      data: buildOrder({
        payment: { method: "online", label: "UPI", status: "pending" },
        totals: { subtotal: 150, taxes: 0, deliveryFee: 0, grandTotal: -50 },
        tipAmount: 0,
        loyaltyPointsRedeemed: 0,
      }),
    } as any);
    const { container, unmount } = await mount();
    expect(container.textContent).not.toContain("No payment due");
    expect(container.textContent).toContain("Awaiting Payment");
    expect(container.querySelector('[data-testid="zero-payable-order-notice"]')).toBeNull();
    await unmount();
  });

  it("keeps rendering when a legacy order carries no payment block", async () => {
    // F2 regression: the route read `order.payment.status` unguarded. A doc
    // hydrated without a payment block crashed the whole details page.
    vi.mocked(orderRepository.getOrder).mockResolvedValue({
      success: true,
      data: buildOrder({ payment: undefined }),
    } as any);
    const { container, unmount } = await mount();
    expect(container.textContent).toContain("BG-HOOK1");
    expect(container.textContent).toContain("Payment ·");
    expect(container.textContent).toContain("Awaiting Payment");
    expect(container.textContent).not.toContain("undefined");
    await unmount();
  });

  it("keeps rendering when a legacy order carries no status (W14-R1-F01)", async () => {
    // A cached legacy/malformed doc can lack `status`. The badge and the
    // timeline read it unguarded and crashed the page; the route must
    // normalize to the honest unknown meta instead.
    vi.mocked(orderRepository.getOrder).mockResolvedValue({
      success: true,
      data: buildOrder({ status: undefined }),
    } as any);
    vi.mocked(orderRepository.getTracking).mockResolvedValue({
      success: true,
      data: {
        orderId: "ord_hook_1",
        status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
        steps: [{ code: "PLACED", title: "Order confirmed", state: "current" }],
        refreshedAt: new Date().toISOString(),
      },
    } as any);
    const { container, unmount } = await mount();
    expect(container.textContent).toContain("BG-HOOK1");
    // Unknown copy, never a false kitchen claim.
    expect(container.textContent).toContain("Update in progress");
    expect(container.textContent).not.toContain("undefined");
    await unmount();
  });

  it("keeps rendering when the order genuinely does not exist", async () => {
    vi.mocked(orderRepository.getOrder).mockResolvedValue({
      success: true,
      data: null,
    } as any);
    const { container, unmount } = await mount();
    expect(container.textContent).toContain("Order not found");
    await unmount();
  });

  it("surfaces a retry instead of 'not found' when the load fails", async () => {
    vi.mocked(orderRepository.getOrder).mockResolvedValue({
      success: false,
      error: { code: "NETWORK", message: "Backend unreachable." },
    } as any);
    vi.mocked(orderRepository.getTracking).mockResolvedValue({
      success: false,
      error: { code: "NETWORK", message: "Backend unreachable." },
    } as any);
    const { container, unmount } = await mount();
    expect(container.textContent).toContain("Couldn't load this order");
    expect(container.textContent).not.toContain("Order not found");
    await unmount();
  });

  // W7-R1-F2 — the unpaid-order cancel on THIS page used to run with no
  // try/catch and no finally: a rejection stranded the button at
  // "Cancelling…" forever, and every server refusal was replaced with generic
  // retry copy. These pin both directions, mirroring the tracking card.
  describe("unpaid order cancellation (W7-R1-F2)", () => {
    const unpaidOrder = () =>
      buildOrder({
        payment: { method: "online", label: "Awaiting payment", status: "pending" },
      });

    async function openCancelDialog(container: HTMLElement) {
      const opener = [...container.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Cancel order",
      );
      expect(opener, "Cancel order button").toBeTruthy();
      await act(async () => opener!.click());
      const dialog = [...document.body.querySelectorAll('[role="dialog"]')].find((candidate) =>
        candidate.textContent?.includes("Cancel this unpaid order?"),
      );
      expect(dialog, "cancel confirmation dialog").toBeTruthy();
      const confirm = [...dialog!.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Cancel order",
      );
      expect(confirm, "confirm cancellation button").toBeTruthy();
      return confirm as HTMLButtonElement;
    }

    function cancelButton(container: HTMLElement): HTMLButtonElement {
      const button = [...container.querySelectorAll("button")].find((candidate) =>
        candidate.textContent?.trim().startsWith("Cancel"),
      );
      expect(button, "Cancel order button after the attempt").toBeTruthy();
      return button as HTMLButtonElement;
    }

    it("re-enables the button and reports the failure when cancellation throws", async () => {
      vi.mocked(orderRepository.getOrder).mockResolvedValue({
        success: true,
        data: unpaidOrder(),
      } as any);
      vi.mocked(orderRepository.cancelOrder).mockRejectedValue(new Error("network down"));

      const { container, unmount } = await mount();
      const confirm = await openCancelDialog(container);
      await act(async () => confirm.click());
      await act(async () => {});

      const button = cancelButton(container);
      expect(button.disabled).toBe(false);
      expect(button.textContent).not.toMatch(/cancelling/i);
      const alert = container.querySelector('[data-testid="cancel-error"][role="alert"]');
      expect(alert).not.toBeNull();
      expect(alert?.textContent).toBe("We couldn't cancel this order. Please try again.");
      await unmount();
    });

    it("renders the server's refusal verbatim instead of generic retry copy", async () => {
      const refusal =
        "A delivery partner is already assigned — please contact the store to cancel this order.";
      vi.mocked(orderRepository.getOrder).mockResolvedValue({
        success: true,
        data: unpaidOrder(),
      } as any);
      vi.mocked(orderRepository.cancelOrder).mockResolvedValue({
        success: false,
        error: { code: "ORDER_NOT_CANCELLABLE", message: refusal },
      } as any);

      const { container, unmount } = await mount();
      const confirm = await openCancelDialog(container);
      await act(async () => confirm.click());
      await act(async () => {});

      const alert = container.querySelector('[data-testid="cancel-error"][role="alert"]');
      expect(alert?.textContent).toBe(refusal);
      expect(cancelButton(container).disabled).toBe(false);
      await unmount();
    });
  });

  // A08 B5 — the server-written reconciliation marker is the ONLY customer-facing
  // channel for money the backend parked (every park collection is brand-only).
  // The checkout-time recovery panel only ever rendered when the app was open at
  // charge time, so a webhook-confirmed payer had no surface at all. These pin
  // both directions: it must appear when the marker is present, and stay silent
  // when it is not — and it must never leak the ops `reason` code as copy.
  describe("reconciliation marker (A08 B5)", () => {
    const withMarker = (reason: string) =>
      buildOrder({
        reconciliation: {
          state: "payment_review",
          reason,
          razorpayPaymentId: "pay_marker_1",
          // The server writes FieldValue.serverTimestamp() (a Timestamp object),
          // never an ISO string — model the value the writer can actually emit.
          updatedAt: { seconds: 0, nanoseconds: 0 },
        },
      });

    it("renders the recovery panel with the payment reference for a parked amount", async () => {
      vi.mocked(orderRepository.getOrder).mockResolvedValue({
        success: true,
        data: withMarker("confirm_amount_mismatch"),
      } as any);
      const { container, unmount } = await mount();
      // Page-rendered control: the assertions below must not pass on a page that
      // never left the skeleton / "not found" state.
      expect(container.textContent).toContain("BG-HOOK1");
      expect(container.querySelector("[data-recovery-reason]")).not.toBeNull();
      // The three things the payer needs: do-not-pay-again, the reference, and
      // a way out. The gateway payment id (not a signature) is the reference.
      expect(container.textContent).toContain("Do not pay again");
      expect(container.textContent).toContain("pay_marker_1");
      expect(container.textContent).toContain("Contact support");
      // Ops vocabulary must never be rendered as customer copy.
      expect(container.textContent).not.toContain("confirm_amount_mismatch");
      await unmount();
    });

    it("maps a capture on a cancelled order to the terminal copy, not sync-pending", async () => {
      vi.mocked(orderRepository.getOrder).mockResolvedValue({
        success: true,
        data: withMarker("capture_on_cancelled_order"),
      } as any);
      const { container, unmount } = await mount();
      expect(container.textContent).toContain("BG-HOOK1");
      expect(container.querySelector('[data-recovery-reason="ORDER_TERMINAL"]')).not.toBeNull();
      // Copy control: the attribute alone would still pass if the panel rendered
      // the sync-pending body behind the terminal reason.
      expect(container.textContent).toContain("can no longer be confirmed");
      expect(container.textContent).not.toContain("capture_on_cancelled_order");
      await unmount();
    });

    it("renders no recovery panel for an ordinary order", async () => {
      const { container, unmount } = await mount();
      // Same page-rendered control: a skeleton would also have no panel.
      expect(container.textContent).toContain("BG-HOOK1");
      expect(container.querySelector("[data-recovery-reason]")).toBeNull();
      expect(container.textContent).not.toContain("Do not pay again");
      await unmount();
    });

    it("ignores a null marker and degrades an unknown reason to sync-pending copy", async () => {
      // An explicit null is what the confirming writers set when they retire a
      // marker; it must read as "ordinary order", not as a panel.
      vi.mocked(orderRepository.getOrder).mockResolvedValue({
        success: true,
        data: buildOrder({ reconciliation: null }),
      } as any);
      const nullCase = await mount();
      expect(nullCase.container.textContent).toContain("BG-HOOK1");
      expect(nullCase.container.querySelector("[data-recovery-reason]")).toBeNull();
      await nullCase.unmount();

      // Forward-compatible ops code: the gate is `state`, so a reason this
      // build has never seen must still show the honest do-not-pay-again copy
      // (and never the raw code).
      vi.mocked(orderRepository.getOrder).mockResolvedValue({
        success: true,
        data: withMarker("confirm_something_new"),
      } as any);
      const unknownCase = await mount();
      expect(unknownCase.container.textContent).toContain("BG-HOOK1");
      expect(
        unknownCase.container.querySelector('[data-recovery-reason="PAYMENT_SYNC_PENDING"]'),
      ).not.toBeNull();
      expect(unknownCase.container.textContent).not.toContain("confirm_something_new");
      await unknownCase.unmount();
    });
  });
});
