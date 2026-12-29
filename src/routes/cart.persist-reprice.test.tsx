// @vitest-environment jsdom
/**
 * Cold-boot stale-price regression (`cart.tsx` price-verification effect).
 *
 * `cartStore` has `skipHydration: true` and `__root.tsx` rehydrates it only
 * AFTER async auth bootstrap. `useHydrated()` flips on first mount, while
 * `lines` is still `[]`. The price-verification effect must NOT treat that
 * pre-persist empty snapshot as a verified cart and must NOT compute totals
 * from stale cached `unitPrice`; once `persist.rehydrate()` completes it must
 * re-verify the ACTUAL rehydrated lines (refreshing `unitPrice` via live menu
 * revalidation) before marking `pricesVerified` and unblocking Pay.
 *
 * Uses a FRESH store module per test (`vi.resetModules()` + dynamic imports)
 * so `persist.hasHydrated()` genuinely starts false on every cold boot.
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Product } from "@/features/menu/models";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({
  navigate: vi.fn(),
  useHydratedStartsFalse: false,
  validateAndRefreshPriceLock: vi.fn(),
  calculateTotals: vi.fn(),
  validateCart: vi.fn(),
  prepareCheckout: vi.fn(),
  updateQuantity: vi.fn(),
  removeItem: vi.fn(),
  updateNotes: vi.fn(),
  clear: vi.fn(),
}));

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), info: vi.fn() }),
}));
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
    rightSlot,
  }: {
    children?: React.ReactNode;
    bottomSlot?: React.ReactNode;
    rightSlot?: React.ReactNode;
  }) => (
    <main>
      {rightSlot}
      {children}
      {bottomSlot}
    </main>
  ),
}));
// React DOM hydration has ALREADY finished (as on real cold boot) — only the
// cart store's persist rehydrate is still pending behind auth bootstrap.
vi.mock("@/shared/hooks/useHydrated", () => ({
  // Faithful replica when `fixture.useHydratedStartsFalse` is set; otherwise
  // already true on first render (the harder cold-boot race).
  useHydrated: () => {
    const [h, setH] = React.useState(!fixture.useHydratedStartsFalse);
    React.useEffect(() => setH(true), []);
    return fixture.useHydratedStartsFalse ? h : true;
  },
}));
vi.mock("@/shared/hooks/useKitchenHours", () => ({
  useKitchenHours: () => ({ isOpen: true, isClosed: false }),
}));
vi.mock("@/shared/components/feedback/KitchenClosedBanner", () => ({
  KitchenClosedBanner: () => null,
}));
vi.mock("@/shared/components/common/ConfirmDialog", () => ({ ConfirmDialog: () => null }));
vi.mock("@/shared/components/feedback/FailureState", () => ({ FailureState: () => null }));
vi.mock("@/shared/components/feedback/Skeleton", () => ({ Skeleton: () => null }));
vi.mock("@/shared/components/common/BrandMascot", () => ({ BrandMascot: () => null }));
vi.mock("@/features/orders/components/RecentOrdersRail", () => ({ RecentOrdersRail: () => null }));
vi.mock("@/features/stores/components/FulfillmentSheet", () => ({ FulfillmentSheet: () => null }));
vi.mock("@/features/cart/components/CartItemRow", () => ({
  CartItemRow: ({ line }: { line: { lineId: string; unitPrice: number } }) => (
    <div data-testid="line-row" data-line-id={line.lineId}>
      line-price {line.unitPrice}
    </div>
  ),
}));
vi.mock("@/features/cart/components/CookingInstructionsSection", () => ({
  CookingInstructionsSection: () => null,
}));
vi.mock("@/features/cart/components/PromoInput", () => ({ PromoInput: () => null }));
vi.mock("@/features/cart/components/BillBreakdown", () => ({
  BillBreakdown: ({ subtotal, toPay }: { subtotal: number; toPay: number }) => (
    <div data-testid="bill-breakdown">
      verified subtotal {subtotal} toPay {toPay}
    </div>
  ),
}));
vi.mock("@/features/stores/state/storeStore", () => ({
  useStoreSelection: (select: (state: unknown) => unknown) =>
    select({
      activeStore: { id: "store_1", name: "Test Store" },
      fulfillment: "takeaway",
      setFulfillment: vi.fn(),
    }),
}));
vi.mock("@/features/checkout", () => {
  const checkoutState = {
    checkoutFees: { status: "idle" },
    bindNotesScope: vi.fn(),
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
  selectIsAuthenticated: () => false,
}));
// Mock ONLY the repository seam; `@/features/cart` barrel re-exports the REAL
// `useCartStore` (real persist + real `revalidateWithProducts`).
vi.mock("@/features/cart/repositories/CartRepository", () => ({
  cartRepository: {
    calculateTotals: fixture.calculateTotals,
    validateAndRefreshPriceLock: fixture.validateAndRefreshPriceLock,
    validateCart: fixture.validateCart,
    prepareCheckout: fixture.prepareCheckout,
    updateQuantity: fixture.updateQuantity,
    removeItem: fixture.removeItem,
    updateNotes: fixture.updateNotes,
    clear: fixture.clear,
  },
  CartRepository: class {},
}));

interface FreshHarness {
  useCartStore: typeof import("@/features/cart/state/cartStore").useCartStore;
  CartPage: React.ComponentType;
}

async function loadFresh(): Promise<FreshHarness> {
  vi.resetModules();
  const [{ useCartStore }, { Route }] = await Promise.all([
    import("@/features/cart/state/cartStore"),
    import("./cart"),
  ]);
  const CartPage = (Route as unknown as { options: { component: React.ComponentType } }).options
    .component;
  return { useCartStore, CartPage };
}

function seedPersistedCart(lines: Array<Record<string, unknown>>) {
  window.localStorage.setItem(
    "burg.cart",
    JSON.stringify({
      version: 6,
      state: {
        storeId: lines.length ? "store_1" : null,
        lines,
        promo: null,
        priceLockExpiresAt: Date.now() - 60_000, // expired lock from days ago
        authoringUid: null, // guest-authored cart survives for guest
      },
    }),
  );
}

const staleLine = {
  lineId: "l1",
  productId: "prod_1",
  storeId: "store_1",
  name: "Smash Burger",
  unitPrice: 149, // stale cached price; POS price has since risen to ₹299
  price: 149,
  quantity: 1,
  modifiers: [],
  availability: "available",
};

const liveProduct = { id: "prod_1", name: "Smash Burger", price: 299, inStock: true } as Product;

let container: HTMLDivElement;
let root: Root | null = null;

function summaryText(): string {
  return container.querySelector('[data-testid="cart-summary"]')?.textContent ?? "";
}

function checkoutButton(): HTMLElement | undefined {
  return Array.from(container.querySelectorAll("button")).find((node) =>
    node.textContent?.includes("Proceed to Checkout"),
  );
}

async function flush(ticks = 4) {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

beforeEach(() => {
  window.localStorage.clear();
  for (const fn of Object.values(fixture)) {
    if (typeof fn === "function" && "mockReset" in fn) {
      (fn as ReturnType<typeof vi.fn>).mockReset();
    }
  }
  fixture.useHydratedStartsFalse = false;
  fixture.calculateTotals.mockImplementation(async () => {
    // Mirror CartRepository.calculateTotals: read lines at call time.
    const mod = await import("@/features/cart/state/cartStore");
    const lines = mod.useCartStore.getState().lines;
    const subtotal = lines.reduce((sum, l) => sum + l.unitPrice * l.quantity, 0);
    return {
      success: true,
      data: {
        subtotal,
        itemDiscount: 0,
        promoDiscount: 0,
        taxes: 0,
        deliveryFee: 0,
        packingFee: 0,
        grandTotal: subtotal,
      },
    };
  });
  container = document.createElement("div");
  document.body.append(container);
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  container.remove();
  document.body.innerHTML = "";
  window.localStorage.clear();
});

describe("cart cold-boot price verification after cart persist rehydration", () => {
  it("never verifies pre-hydration empty lines; reprices rehydrated stale unitPrice before totals and Pay", async () => {
    seedPersistedCart([staleLine]);
    const { useCartStore, CartPage } = await loadFresh();
    expect(useCartStore.persist.hasHydrated()).toBe(false);

    // Hold the live re-check open so we can assert the in-flight window AFTER
    // persisted lines land is still fail-closed (no ₹149 total, Pay blocked).
    let releaseReprice: (() => void) | null = null;
    fixture.validateAndRefreshPriceLock.mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseReprice = () => {
            // Real repository calls `revalidateWithProducts` (which replaces
            // `unitPrice` with live menu price) BEFORE resolving revalidated.
            const res = useCartStore.getState().revalidateWithProducts([liveProduct]);
            resolve({ success: true, data: { revalidated: true, messages: res.messages } });
          };
        }),
    );

    root = createRoot(container);
    await act(async () => root!.render(<CartPage />));
    await flush();

    // First mount already has `useHydrated() === true`, but cart persist is NOT
    // hydrated: the empty-lines branch must NOT mark prices verified.
    expect(useCartStore.persist.hasHydrated()).toBe(false);
    expect(fixture.validateAndRefreshPriceLock).not.toHaveBeenCalled();
    expect(fixture.calculateTotals).not.toHaveBeenCalled();

    // Auth bootstrap settles in __root.tsx -> cart persist rehydrates.
    await act(async () => {
      await useCartStore.persist.rehydrate();
    });
    await flush();

    expect(useCartStore.persist.hasHydrated()).toBe(true);
    // Persisted stale line is now in the store, and verification ran on IT.
    expect(useCartStore.getState().lines).toHaveLength(1);
    expect(fixture.validateAndRefreshPriceLock).toHaveBeenCalledTimes(1);
    // While the live menu check is still in flight, cached ₹149 is NOT billed.
    expect(useCartStore.getState().lines[0]?.unitPrice).toBe(149);
    expect(fixture.calculateTotals).not.toHaveBeenCalled();
    expect(summaryText()).toContain("Re-checking live menu prices");
    expect(summaryText()).not.toContain("149.00");
    expect(checkoutButton()?.getAttribute("aria-disabled")).toBe("true");
    expect(container.querySelector('[data-testid="bill-breakdown"]')).toBeNull();

    // Live menu answers with ₹299.
    await act(async () => {
      releaseReprice?.();
    });
    await flush();

    expect(useCartStore.getState().lines[0]?.unitPrice).toBe(299);
    expect(useCartStore.getState().lines[0]?.price).toBe(299);
    expect(fixture.calculateTotals).toHaveBeenCalled();
    expect(container.querySelector('[data-testid="line-row"]')?.textContent).toContain(
      "line-price 299",
    );
    expect(container.querySelector('[data-testid="bill-breakdown"]')?.textContent).toContain(
      "verified subtotal 299",
    );
    expect(summaryText()).not.toContain("Re-checking live menu prices");
    expect(checkoutButton()?.getAttribute("aria-disabled")).not.toBe("true");
    // No infinite re-verify loop from the repriced lines commit.
    expect(fixture.validateAndRefreshPriceLock).toHaveBeenCalledTimes(1);
  });

  it("works on a normal client mount with real useHydrated timing (false -> true before persist)", async () => {
    fixture.useHydratedStartsFalse = true;
    seedPersistedCart([staleLine]);
    const { useCartStore, CartPage } = await loadFresh();
    fixture.validateAndRefreshPriceLock.mockImplementation(async () => {
      const res = useCartStore.getState().revalidateWithProducts([liveProduct]);
      return { success: true, data: { revalidated: true, messages: res.messages } };
    });

    root = createRoot(container);
    await act(async () => root!.render(<CartPage />));
    await flush();
    // Even after several ticks of mount effects, persist still not rehydrated.
    expect(fixture.validateAndRefreshPriceLock).not.toHaveBeenCalled();
    expect(fixture.calculateTotals).not.toHaveBeenCalled();

    await act(async () => {
      await useCartStore.persist.rehydrate();
    });
    await flush();

    expect(useCartStore.getState().lines[0]?.unitPrice).toBe(299);
    expect(fixture.validateAndRefreshPriceLock).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="bill-breakdown"]')?.textContent).toContain(
      "verified subtotal 299",
    );
  });

  it("a cart that is ALREADY hydrated on mount verifies immediately", async () => {
    seedPersistedCart([staleLine]);
    const { useCartStore, CartPage } = await loadFresh();
    await useCartStore.persist.rehydrate();
    expect(useCartStore.persist.hasHydrated()).toBe(true);
    expect(useCartStore.getState().lines[0]?.unitPrice).toBe(149);

    fixture.validateAndRefreshPriceLock.mockImplementation(async () => {
      const res = useCartStore.getState().revalidateWithProducts([liveProduct]);
      return { success: true, data: { revalidated: true, messages: res.messages } };
    });

    root = createRoot(container);
    await act(async () => root!.render(<CartPage />));
    await flush();

    expect(fixture.validateAndRefreshPriceLock).toHaveBeenCalledTimes(1);
    expect(useCartStore.getState().lines[0]?.unitPrice).toBe(299);
    expect(container.querySelector('[data-testid="bill-breakdown"]')?.textContent).toContain(
      "verified subtotal 299",
    );
  });

  it("a genuinely EMPTY cart after persist rehydration marks prices verified (recomputes) and keeps empty UX", async () => {
    seedPersistedCart([]);
    const { useCartStore, CartPage } = await loadFresh();
    fixture.validateAndRefreshPriceLock.mockResolvedValue({
      success: true,
      data: { revalidated: true, messages: [] },
    });

    root = createRoot(container);
    await act(async () => root!.render(<CartPage />));
    await flush();

    // Not marked verified yet -> recompute effect did not fire pre-hydration.
    expect(fixture.calculateTotals).not.toHaveBeenCalled();

    await act(async () => {
      await useCartStore.persist.rehydrate();
    });
    await flush();

    // Empty after hydration -> pricesVerified(true) with NO menu price call.
    expect(useCartStore.getState().lines).toHaveLength(0);
    expect(fixture.validateAndRefreshPriceLock).not.toHaveBeenCalled();
    expect(fixture.calculateTotals).toHaveBeenCalled();
    expect(container.textContent).toContain("Your burger box is empty");
  });
});
