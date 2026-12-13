/**
 * Cart microcopy/a11y regressions:
 *  - the decorative empty-state mascot must not announce its brand alt text
 *    next to the "empty" heading (it carries no information);
 *  - the items heading must singularise for a one-item box ("Item in Box (1)").
 * @vitest-environment jsdom
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({
  navigate: vi.fn(),
  calculateTotals: vi.fn(),
  itemCount: 0,
  cartState: {
    lines: [] as Array<Record<string, unknown>>,
    syncPending: false,
    promo: null,
    status: "empty",
    error: null,
    priceLockExpiresAt: null,
  },
}));

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: Record<string, unknown>) => ({ options }),
  useNavigate: () => fixture.navigate,
  Link: ({
    to,
    className,
    children,
  }: {
    to: string;
    className?: string;
    children?: React.ReactNode;
  }) => (
    <a href={to} className={className}>
      {children}
    </a>
  ),
}));
vi.mock("@/shared/layouts/AppShell", () => ({
  AppShell: ({
    children,
    rightSlot,
    bottomSlot,
  }: {
    children: React.ReactNode;
    rightSlot?: React.ReactNode;
    bottomSlot?: React.ReactNode;
  }) => (
    <div>
      {rightSlot}
      {children}
      {bottomSlot}
    </div>
  ),
}));
vi.mock("@/shared/hooks/useHydrated", () => ({ useHydrated: () => true }));
vi.mock("@/shared/hooks/useKitchenHours", () => ({
  useKitchenHours: () => ({ isOpen: true }),
}));
vi.mock("@/shared/components/feedback/KitchenClosedBanner", () => ({
  KitchenClosedBanner: () => null,
}));
vi.mock("@/shared/components/common/ConfirmDialog", () => ({
  ConfirmDialog: () => null,
}));
vi.mock("@/features/stores/components/FulfillmentSheet", () => ({
  FulfillmentSheet: () => null,
}));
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
  };
  const useCheckoutStore = (select: (state: typeof checkoutState) => unknown) =>
    select(checkoutState);
  return {
    useCheckoutStore: Object.assign(useCheckoutStore, {
      getState: () => checkoutState,
    }),
  };
});
vi.mock("@/features/addresses", () => ({
  useAddressStore: (select: (state: { selectedAddress: null }) => unknown) =>
    select({ selectedAddress: null }),
  selectSelectedAddress: (state: { selectedAddress: null }) => state.selectedAddress,
}));
vi.mock("@/features/cart", () => ({
  cartRepository: {
    calculateTotals: fixture.calculateTotals,
    updateQuantity: vi.fn(),
    removeItem: vi.fn(),
    clear: vi.fn(),
    validateCart: vi.fn(),
    prepareCheckout: vi.fn(),
  },
  useCartStore: (select: (state: typeof fixture.cartState) => unknown) => select(fixture.cartState),
  selectItemCount: () => fixture.itemCount,
  CartItemRow: () => null,
  BillBreakdown: () => null,
  PromoInput: () => null,
  CookingInstructionsSection: () => null,
}));

import { Route as CartRoute } from "./cart";

const CartPage = (CartRoute as unknown as { options: { component: React.ComponentType } }).options
  .component;

let container: HTMLDivElement;
let root: Root;

const line = (quantity: number) => ({
  lineId: "line_1",
  productId: "product_1",
  storeId: "store_1",
  name: "Test Burger",
  unitPrice: 199,
  quantity,
  modifiers: [],
  availability: "available",
});

async function mount() {
  await act(async () => root.render(<CartPage />));
  await act(async () => {});
}

beforeEach(() => {
  fixture.calculateTotals.mockReset();
  fixture.calculateTotals.mockResolvedValue({
    success: true,
    data: {
      subtotal: 199,
      itemDiscount: 0,
      promoDiscount: 0,
      taxes: 9.95,
      cgst: 4.98,
      sgst: 4.97,
      deliveryFee: 0,
      packingFee: 0,
    },
  });
  fixture.cartState.lines = [];
  fixture.cartState.syncPending = false;
  fixture.cartState.promo = null;
  fixture.cartState.status = "empty";
  fixture.cartState.error = null;
  fixture.itemCount = 0;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe("cart empty-state mascot", () => {
  it("is decorative: empty alt text, not the brand name", async () => {
    await mount();
    expect(container.querySelector("h2")?.textContent).toBe("Your burger box is empty");
    const mascot = container.querySelector<HTMLImageElement>('img[src*="burgonomics-logo"]');
    expect(mascot, "empty-state mascot").not.toBeNull();
    expect(mascot!.alt).toBe("");
  });
});

describe("cart items heading pluralisation", () => {
  it.each([
    [1, "Item in Box (1)"],
    [2, "Items in Box (2)"],
  ])("renders %s item(s) as %j", async (count, heading) => {
    fixture.cartState.lines = [line(count)];
    fixture.cartState.status = "ready";
    fixture.itemCount = count;
    await mount();
    expect(container.querySelector("#items-heading")?.textContent).toBe(heading);
  });
});
