// @vitest-environment jsdom
/**
 * Cart billing honesty (audit 2026-12-01 §1 + §3).
 *
 * §1 — a totals recompute that fails used to be dropped silently, leaving the
 * previous basket's figure behind a live "Proceed to Checkout". A failed
 * computation must clear the amount, say so, and disable the CTA.
 *
 * §3 — `addItem` persists the caller's `unitPrice` (`burg.cart` is device-local
 * and writable), so a ₹1 line is an ESTIMATE. The cart re-verifies against the
 * live menu on mount and shows a re-checking state — never a ₹1 payable.
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({
  navigate: vi.fn(),
  calculateTotals: vi.fn(),
  validatePrices: vi.fn(),
  validateCart: vi.fn(),
  prepareCheckout: vi.fn(),
  updateQuantity: vi.fn(),
  removeItem: vi.fn(),
  updateNotes: vi.fn(),
  clear: vi.fn(),
  cartState: {
    lines: [] as Array<Record<string, unknown>>,
    syncPending: false,
    promo: null,
    status: "empty",
    error: null,
    priceLockExpiresAt: null,
  },
}));

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: Record<string, unknown>) => ({ options }),
  useNavigate: () => fixture.navigate,
  Link: ({ children, className }: { children?: React.ReactNode; className?: string }) => (
    <a className={className}>{children}</a>
  ),
}));
vi.mock("@/shared/layouts/AppShell", () => ({
  AppShell: ({
    children,
    bottomSlot,
  }: {
    children?: React.ReactNode;
    bottomSlot?: React.ReactNode;
  }) => (
    <main>
      {children}
      {bottomSlot}
    </main>
  ),
}));
vi.mock("@/shared/hooks/useHydrated", () => ({ useHydrated: () => true }));
vi.mock("@/shared/hooks/useKitchenHours", () => ({
  useKitchenHours: () => ({ isOpen: true, isClosed: false }),
}));
vi.mock("@/shared/components/feedback/KitchenClosedBanner", () => ({
  KitchenClosedBanner: () => null,
}));
vi.mock("@/shared/components/common/ConfirmDialog", () => ({ ConfirmDialog: () => null }));
vi.mock("@/shared/components/feedback/FailureState", () => ({ FailureState: () => null }));
vi.mock("@/shared/components/feedback/Skeleton", () => ({ Skeleton: () => null }));
vi.mock("@/features/orders/components/RecentOrdersRail", () => ({ RecentOrdersRail: () => null }));
vi.mock("@/features/stores/components/FulfillmentSheet", () => ({ FulfillmentSheet: () => null }));
vi.mock("@/features/stores/state/storeStore", () => ({
  useStoreSelection: (select: (state: unknown) => unknown) =>
    select({
      activeStore: { id: "store_1", name: "Test Store" },
      fulfillment: "delivery",
      setFulfillment: vi.fn(),
    }),
}));
vi.mock("@/features/checkout", () => {
  const checkoutState = {
    orderNotes: "",
    tipAmount: 0,
    bindNotesScope: vi.fn(),
    captureNotesDraft: vi.fn(() => ({ uid: null, storeId: "store_1", revision: 0 })),
    clearNotesAfterCompletedOrder: vi.fn(),
  };
  const useCheckoutStore = (select: (state: typeof checkoutState) => unknown) =>
    select(checkoutState);
  return { useCheckoutStore: Object.assign(useCheckoutStore, { getState: () => checkoutState }) };
});
vi.mock("@/features/addresses", () => ({
  useAddressStore: (select: (state: { selectedAddress: null }) => unknown) =>
    select({ selectedAddress: null }),
  selectSelectedAddress: (state: { selectedAddress: null }) => state.selectedAddress,
}));
vi.mock("@/features/auth/state/authStore", () => ({
  useAuthStore: (select: (state: { user: null }) => unknown) => select({ user: null }),
  selectIsAuthenticated: (state: { user: unknown }) => Boolean(state.user),
}));
vi.mock("@/features/cart", () => ({
  cartRepository: {
    calculateTotals: fixture.calculateTotals,
    validateAndRefreshPriceLock: fixture.validatePrices,
    validateCart: fixture.validateCart,
    prepareCheckout: fixture.prepareCheckout,
    updateQuantity: fixture.updateQuantity,
    removeItem: fixture.removeItem,
    updateNotes: fixture.updateNotes,
    clear: fixture.clear,
  },
  useCartStore: (select: (state: typeof fixture.cartState) => unknown) => select(fixture.cartState),
  selectItemCount: () => fixture.cartState.lines.length,
  CartItemRow: () => null,
  BillBreakdown: ({ subtotal }: { subtotal: number }) => (
    <div data-testid="bill-breakdown">subtotal {subtotal}</div>
  ),
  DeliveryTipSelector: () => null,
  PromoInput: ({ onChanged }: { onChanged: () => void }) => (
    <button type="button" onClick={() => onChanged()}>
      Refresh bill
    </button>
  ),
  CookingInstructionsSection: () => null,
}));
vi.mock("@/features/cart/state/cartStore", () => ({
  useCartStore: (select: (state: typeof fixture.cartState) => unknown) => select(fixture.cartState),
  selectItemCount: () => fixture.cartState.lines.length,
}));

import { Route as CartRoute } from "./cart";

const CartPage = (CartRoute as unknown as { options: { component: React.ComponentType } }).options
  .component;

const TOTALS_199 = {
  success: true,
  data: {
    subtotal: 199,
    itemDiscount: 0,
    promoDiscount: 0,
    taxes: 0,
    deliveryFee: 0,
    packingFee: 0,
    grandTotal: 199,
  },
};

let container: HTMLDivElement;
let root: Root;

function seedLine(unitPrice: number) {
  fixture.cartState.lines = [
    {
      lineId: "line_1",
      productId: "product_1",
      storeId: "store_1",
      name: "Test Burger",
      unitPrice,
      quantity: 1,
      modifiers: [],
      availability: "available",
    },
  ];
  fixture.cartState.status = "ready";
}

function summary(): HTMLElement | null {
  return container.querySelector<HTMLElement>('[data-testid="cart-summary"]');
}

function checkoutButton(): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll("button")).find((node) =>
    node.textContent?.includes("Proceed to Checkout"),
  ) as HTMLButtonElement | undefined;
}

const mount = async () => {
  await act(async () => root.render(<CartPage />));
  await act(async () => {});
};

beforeEach(() => {
  fixture.validatePrices.mockReset();
  fixture.calculateTotals.mockReset();
  fixture.validatePrices.mockResolvedValue({
    success: true,
    data: { revalidated: true, messages: [] },
  });
  fixture.calculateTotals.mockResolvedValue(TOTALS_199);
  fixture.cartState.syncPending = false;
  fixture.cartState.promo = null;
  fixture.cartState.error = null;
  fixture.cartState.priceLockExpiresAt = null;
  seedLine(199);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("cart totals recompute failure (fail closed)", () => {
  it("clears the stale total, shows an error and disables checkout", async () => {
    await mount();
    expect(summary()?.textContent).toContain("199.00");
    expect(checkoutButton()?.disabled).toBe(false);

    // The next computation fails (e.g. pricing config unavailable).
    fixture.calculateTotals.mockResolvedValue({
      success: false,
      error: { code: "PRICING_CALCULATION_ERROR", message: "pricing config missing" },
    });
    const refresh = Array.from(container.querySelectorAll("button")).find((node) =>
      node.textContent?.includes("Refresh bill"),
    )!;
    await act(async () => refresh.click());
    await act(async () => {});

    // The old ₹199 must not survive behind a live CTA.
    expect(summary()?.textContent).not.toContain("199.00");
    const alert = container.querySelector('[role="alert"]');
    expect(alert, "fail-closed billing alert").not.toBeNull();
    expect(alert!.textContent?.toLowerCase()).toContain("couldn't compute your bill");
    // Blocked but perceivable: focusable with aria-disabled (no native
    // disabled); the visible alert carries the reason on this screen.
    expect(checkoutButton()?.disabled).toBe(false);
    expect(checkoutButton()?.getAttribute("aria-disabled")).toBe("true");
    // Raw error text never reaches customer copy.
    expect(container.textContent).not.toContain("pricing config missing");
  });
});

describe("cart mount-time price verification", () => {
  it("never presents a persisted ₹1 estimate as payable", async () => {
    seedLine(1);
    fixture.calculateTotals.mockResolvedValue({
      success: true,
      data: {
        subtotal: 1,
        itemDiscount: 0,
        promoDiscount: 0,
        taxes: 0,
        deliveryFee: 0,
        packingFee: 0,
        grandTotal: 1,
      },
    });
    let finishReprice: (value: unknown) => void = () => {};
    fixture.validatePrices.mockReturnValue(
      new Promise((resolve) => {
        finishReprice = resolve;
      }),
    );

    await mount();

    // While the live menu has not answered, no amount is payable and the bill
    // is not even computed from the persisted ₹1 line.
    expect(summary()?.textContent?.toLowerCase()).toContain("re-checking");
    expect(summary()?.textContent).not.toContain("1.00");
    // Blocked but perceivable: focusable with aria-disabled (no native
    // disabled) while the live menu has not answered.
    expect(checkoutButton()?.disabled).toBe(false);
    expect(checkoutButton()?.getAttribute("aria-disabled")).toBe("true");
    expect(fixture.calculateTotals).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="bill-breakdown"]')).toBeNull();

    await act(async () => {
      // The real repository replaces the line price from the live menu; the
      // double mirrors that by exposing the catalogue figure for the totals.
      fixture.cartState.lines = [{ ...fixture.cartState.lines[0], unitPrice: 199 }];
      fixture.calculateTotals.mockResolvedValue(TOTALS_199);
      finishReprice({ success: true, data: { revalidated: true, messages: [] } });
    });
    await act(async () => {});

    // After verification the catalogue price is the one on screen.
    expect(fixture.calculateTotals).toHaveBeenCalled();
    expect(summary()?.textContent).toContain("199.00");
    expect(summary()?.textContent).not.toContain("1.00");
    expect(checkoutButton()?.disabled).toBe(false);
  });

  it("pauses checkout when the live menu cannot be re-checked", async () => {
    fixture.validatePrices.mockResolvedValue({
      success: false,
      error: { code: "MENU_FETCH_FAILED", message: "offline" },
    });

    await mount();

    const alert = container.querySelector('[role="alert"]');
    expect(alert, "reprice failure alert").not.toBeNull();
    expect(alert!.textContent?.toLowerCase()).toContain("couldn't re-check today's prices");
    // Blocked but perceivable: focusable with aria-disabled (no native
    // disabled); the visible alert carries the reason on this screen.
    expect(checkoutButton()?.disabled).toBe(false);
    expect(checkoutButton()?.getAttribute("aria-disabled")).toBe("true");
    expect(summary()?.textContent).not.toContain("199.00");
  });
});
