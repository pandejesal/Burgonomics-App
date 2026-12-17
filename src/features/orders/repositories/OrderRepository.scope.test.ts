/** @vitest-environment jsdom */
/**
 * Regression — completion-scope binding for cash replay / fresh submits.
 *
 * 1. A CONFIRMED attempt belonging to a DIFFERENT basket must hydrate without
 *    stamping the live (new) basket's completion scope, or the caller clears
 *    the new cart because an old order succeeded. Same-basket recovery still
 *    stamps the scope.
 * 2. A fresh submit whose cart changes during the totals await must not stamp
 *    a scope captured after the change (the request was built from the
 *    snapshot taken before the await).
 * 3. Account switch while the account lock is being granted: the locked body
 *    must refuse to replay the NEW account's durable attempt under the OLD
 *    account's in-flight call (pinned uid check).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ok } from "@/core/network/http";

const cash = vi.hoisted(() => ({ createCashOrderOnServer: vi.fn() }));
const service = vi.hoisted(() => ({ getOrder: vi.fn() }));
const cartRepo = vi.hoisted(() => ({ calculateTotals: vi.fn() }));
const lockGate = vi.hoisted(() => ({ promise: Promise.resolve() }));

vi.mock("@/features/payments/services/cashOrderService", () => ({
  ...cash,
  CREATE_CASH_ORDER_PATH: "/orders/createCashOrder",
  createCashOrderUrl: () => "http://x/orders/createCashOrder",
}));
vi.mock("@/features/orders/services/ordersService", () => ({ ordersService: service }));
vi.mock("@/features/cart/repositories/CartRepository", () => ({
  cartRepository: cartRepo,
  CartRepository: class {},
}));

import { OrderRepository } from "./OrderRepository";
import { useCartStore } from "@/features/cart/state/cartStore";
import { useStoreSelection } from "@/features/stores/state/storeStore";
import { useCheckoutStore } from "@/features/checkout/state/checkoutStore";
import {
  PENDING_CASH_ORDER_BASE_KEY,
  clearPendingCashOrder,
  markPendingCashOrderConfirmed,
  savePendingCashOrder,
} from "@/features/payments/services/pendingCashOrder";
import {
  cashSubmissionScope,
  setCashSubmissionScope,
} from "@/features/checkout/state/checkoutCompletionScope";
import { configureAuthUidSource, scopedStorageKey } from "@/features/auth/utils/scopedPersistence";

const UID_A = "cust_scope_a";
const UID_B = "cust_scope_b";
let uid = UID_A;
const listeners = new Set<(s: { user: { id: string } }) => void>();
function setUid(next: string) {
  uid = next;
  for (const l of listeners) l({ user: { id: uid } });
}

function liveCart(productId: string, quantity = 1) {
  useCartStore.setState({
    lines: [
      {
        lineId: "l1",
        productId,
        storeId: "s1",
        name: "Burger",
        unitPrice: 100,
        quantity,
        modifiers: [],
        availability: "available",
      },
    ],
    storeId: "s1",
    status: "ready",
  });
}

function saveAttempt(attemptId: string, orderId: string, productId: string) {
  return savePendingCashOrder(attemptId, orderId, {
    orderId,
    storeId: "s1",
    orderType: "takeaway",
    items: [{ productId, quantity: 1 }],
    expectedTotalPaise: 11_900,
  } as never);
}

beforeEach(() => {
  localStorage.clear();
  clearPendingCashOrder();
  setCashSubmissionScope(null);
  lockGate.promise = Promise.resolve();
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: {
      request: async (_key: string, optionsOrClaim: any, maybeClaim?: any) => {
        const claim = maybeClaim ?? optionsOrClaim;
        await lockGate.promise;
        return claim({ name: _key, mode: "exclusive", ifAvailable: false, steal: false });
      },
    },
  });
  cash.createCashOrderOnServer.mockReset();
  cash.createCashOrderOnServer.mockImplementation(async (request: { orderId: string }) =>
    ok({
      orderId: request.orderId,
      replayed: false,
      paymentMethod: "cod",
      paymentChannel: "cash",
      cashDuePaise: 11_900,
      totals: {},
      status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
    }),
  );
  service.getOrder.mockReset();
  service.getOrder.mockImplementation(async (id: string) =>
    ok({
      id,
      status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
      totals: {},
      items: [],
      store: { id: "s1", name: "S" },
      payment: { method: "cod", label: "Cash", status: "CASH_PENDING" },
    } as never),
  );
  cartRepo.calculateTotals.mockReset();
  cartRepo.calculateTotals.mockResolvedValue(
    ok({ subtotal: 100, grandTotal: 119, ...{} } as never),
  );
  useStoreSelection.setState({
    activeStore: { id: "s1", name: "S" } as never,
    fulfillment: "takeaway",
  });
  useCheckoutStore.getState().reset();
  configureAuthUidSource({
    getUid: () => uid,
    subscribe: (l: any) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  });
  setUid(UID_A);
});

describe("OrderRepository — completion scope binding", () => {
  it("confirmed attempt for a different basket hydrates WITHOUT stamping the live scope", async () => {
    saveAttempt("attempt_old", "ord_old", "p1");
    markPendingCashOrderConfirmed("ord_old");
    liveCart("p9", 2); // a genuinely different live basket

    const result = await new OrderRepository(service as never).createCashOrder();

    expect(result.success).toBe(true);
    expect(cash.createCashOrderOnServer).not.toHaveBeenCalled();
    expect(service.getOrder).toHaveBeenCalledWith("ord_old");
    // The new basket's scope must not be authorised for cart-clear/navigation.
    expect(cashSubmissionScope()).toBeNull();
  });

  it("confirmed attempt for the SAME basket still stamps the scope", async () => {
    saveAttempt("attempt_same", "ord_same", "p1");
    markPendingCashOrderConfirmed("ord_same");
    liveCart("p1", 1);

    const result = await new OrderRepository(service as never).createCashOrder();

    expect(result.success).toBe(true);
    expect(cashSubmissionScope()).not.toBeNull();
  });

  it("fresh submit does not stamp a scope for a basket changed during the totals await", async () => {
    liveCart("p1", 1);
    cartRepo.calculateTotals.mockImplementation(async () => {
      liveCart("p9", 3); // basket replaced while totals were in flight
      return ok({ subtotal: 100, grandTotal: 119 } as never);
    });

    const result = await new OrderRepository(service as never).createCashOrder();

    expect(result.success).toBe(true);
    // Request was built from the p1 snapshot...
    const posted = cash.createCashOrderOnServer.mock.calls[0][0] as {
      items: Array<{ productId: string }>;
    };
    expect(posted.items[0].productId).toBe("p1");
    // ...so no completion scope may authorise clearing the p9 cart.
    expect(cashSubmissionScope()).toBeNull();
  });

  it("account switch during lock grant cannot replay the new account's attempt", async () => {
    // Plant a durable attempt under account B's key (built while B is current).
    setUid(UID_B);
    saveAttempt("attempt_b", "ord_b", "p1");
    const bKey = scopedStorageKey(PENDING_CASH_ORDER_BASE_KEY, UID_B);
    const bRaw = localStorage.getItem(bKey);
    localStorage.removeItem(bKey);
    setUid(UID_A);
    localStorage.setItem(bKey, bRaw!);

    liveCart("p1", 1); // same basket shape: without the pin, B's attempt would replay
    let release!: () => void;
    lockGate.promise = new Promise<void>((resolve) => {
      release = resolve;
    });

    const pending = new OrderRepository(service as never).createCashOrder();
    setUid(UID_B); // account switches while A's call waits for the lock
    liveCart("p1", 1); // account-scoped stores reset on switch; reseeding B's basket
    release();
    const result = await pending;

    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).toBe("ATTEMPT_CHANGED");
    expect(cash.createCashOrderOnServer).not.toHaveBeenCalled();
  });
});
