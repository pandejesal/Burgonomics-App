/**
 * Cart checkout CTA — blocked-but-perceivable contract.
 *
 * When the outlet's kitchen is closed the sticky "Kitchen Closed" CTA must
 * stay in the tab order with `aria-disabled` and announce the block reason
 * through `aria-describedby`, instead of a native `disabled` button whose
 * `title`-only reason keyboard and touch AT cannot reach. Clicking while
 * blocked is a no-op: no validation, no checkout preparation, no navigation.
 *
 * Harness mirrors cart.offline-notice.test.tsx (same real route, same faked
 * cart repository); only the kitchen is closed so the CTA blocks on the
 * kitchen reason.
 */
/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({
  navigate: vi.fn(),
  calculateTotals: vi.fn(),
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
  // Closed outlet: the CTA blocks on the kitchen reason below.
  useKitchenHours: () => ({
    isOpen: false,
    isClosed: true,
    closedByStaff: false,
    openLabel: "11:00 AM",
    hoursInvalid: false,
    hoursUnconfigured: false,
  }),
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
  BillBreakdown: () => null,
  DeliveryTipSelector: () => null,
  PromoInput: () => null,
  CookingInstructionsSection: () => null,
}));
vi.mock("@/features/cart/state/cartStore", () => ({
  useCartStore: (select: (state: typeof fixture.cartState) => unknown) => select(fixture.cartState),
  selectItemCount: () => fixture.cartState.lines.length,
}));

import { Route as CartRoute } from "./cart";
import { kitchenClosedMessage } from "@/core/constants/operatingHours";

const CartPage = (CartRoute as unknown as { options: { component: React.ComponentType } }).options
  .component;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  fixture.calculateTotals.mockResolvedValue({
    success: true,
    data: {
      subtotal: 199,
      itemDiscount: 0,
      promoDiscount: 0,
      taxes: 0,
      deliveryFee: 0,
      packingFee: 0,
    },
  });
  fixture.cartState.lines = [
    {
      lineId: "line_1",
      productId: "product_1",
      storeId: "store_1",
      name: "Test Burger",
      unitPrice: 199,
      quantity: 1,
      modifiers: [],
      availability: "available",
    },
  ];
  fixture.cartState.syncPending = false;
  fixture.cartState.status = "ready";
  fixture.cartState.error = null;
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

async function mount() {
  await act(async () => root.render(<CartPage />));
  await act(async () => {});
}

function checkoutButton(): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll("button")).find((b) =>
    /kitchen closed/i.test(b.textContent ?? ""),
  );
  expect(button, "kitchen-closed checkout CTA is rendered").toBeDefined();
  return button as HTMLButtonElement;
}

describe("cart checkout CTA — blocked but perceivable", () => {
  it("stays focusable with the kitchen reason in the accessible description", async () => {
    await mount();
    const cta = checkoutButton();

    // Reachable by Tab: no native disabled, no negative tabindex.
    expect(cta.disabled).toBe(false);
    expect(cta.tabIndex).toBeGreaterThanOrEqual(0);
    cta.focus();
    expect(document.activeElement).toBe(cta);

    // The block is announced instead of living in a title-only tooltip.
    expect(cta.getAttribute("aria-disabled")).toBe("true");
    const describedBy = cta.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    const reason = document.getElementById(describedBy!)?.textContent ?? "";
    // The associated reason is the same sentence the CTA already exposes.
    expect(reason).toBe(cta.getAttribute("title"));
    expect(reason).toBe(
      kitchenClosedMessage({
        closedByStaff: false,
        openLabel: "11:00 AM",
        hoursInvalid: false,
        hoursUnconfigured: false,
      }),
    );
  });

  it("is a no-op while blocked: no validation, no preparation, no navigation", async () => {
    await mount();
    const cta = checkoutButton();
    vi.clearAllMocks();

    await act(async () => {
      cta.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    await act(async () => {});

    expect(fixture.validateCart).not.toHaveBeenCalled();
    expect(fixture.prepareCheckout).not.toHaveBeenCalled();
    expect(fixture.navigate).not.toHaveBeenCalled();
  });

  it("keyboard activation while blocked navigates nowhere and validates nothing", async () => {
    await mount();
    const cta = checkoutButton();
    vi.clearAllMocks();

    // Keyboard activation dispatches a click on a native button; jsdom does
    // not synthesize that click, so the click path above is the behavioural
    // proof — here the key press itself must still cause no side effect.
    cta.focus();
    cta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    cta.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", bubbles: true }));
    await act(async () => {});

    expect(fixture.validateCart).not.toHaveBeenCalled();
    expect(fixture.prepareCheckout).not.toHaveBeenCalled();
    expect(fixture.navigate).not.toHaveBeenCalled();
  });
});
