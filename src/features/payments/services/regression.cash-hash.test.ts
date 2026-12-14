/** @vitest-environment jsdom */
/**
 * Regression: live and stored cash basket hashes must agree.
 *
 * `basketHashOf` deliberately excludes `branchId` on BOTH sides: the live
 * hash is synchronous and carries no branch, while a stored attempt claimed
 * with no bound READY quote carries the branch resolved asynchronously
 * from checkout-config. Folding that branch into only the stored hash made
 * the same basket permanently mismatch (an ambiguous POST could never
 * replay its own order). Legacy stored hashes from before the branch was
 * excluded must still match via recomputation from the stored request,
 * and a genuinely different basket must still be rejected.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ok } from "@/core/network/http";

const cash = vi.hoisted(() => ({ createCashOrderOnServer: vi.fn() }));
const service = vi.hoisted(() => ({ getOrder: vi.fn() }));
const cartRepo = vi.hoisted(() => ({ calculateTotals: vi.fn() }));
const lockState = { held: false };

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

import {
  PENDING_CASH_ORDER_BASE_KEY,
  basketHashOf,
  beginCashSubmit,
  cashAttemptMatchesBasket,
  clearPendingCashOrder,
  readPendingCashOrder,
  savePendingCashOrder,
} from "@/features/payments/services/pendingCashOrder";
import { OrderRepository } from "@/features/orders/repositories/OrderRepository";
import { useCartStore } from "@/features/cart/state/cartStore";
import { useStoreSelection } from "@/features/stores/state/storeStore";
import { useCheckoutStore } from "@/features/checkout/state/checkoutStore";
import { branchIdForQuotedFees } from "@/features/checkout/state/checkoutFeesTypes";
import { configureAuthUidSource, scopedStorageKey } from "@/features/auth/utils/scopedPersistence";

const UID = "cust_cash_hash";
const CHECKOUT_CONFIG_BRANCH = "branch_cfg";
const BASE_BASKET = {
  storeId: "s1",
  orderType: "takeaway",
  items: [{ productId: "p1", quantity: 1 }],
};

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

/**
 * A READY quote bound to ANOTHER store: for the live store `s1` there is no
 * bound quote, so claim-time resolution falls back to checkout-config.
 */
function bindQuoteToAnotherStore() {
  useCheckoutStore.setState({
    checkoutFees: {
      status: "ready",
      orderType: "takeaway",
      packagingFee: 15,
      deliveryFee: 0,
      deliveryQuoteId: null,
      provider: null,
      expiresAt: null,
      storeId: "other_store",
      branchId: "branch_other",
    },
  });
  expect(branchIdForQuotedFees(useCheckoutStore.getState().checkoutFees, "s1")).toBeUndefined();
}

/** The stored attempt as claimed under the checkout-config branch fallback. */
function saveBranchBoundAttempt() {
  return savePendingCashOrder("attempt_hash", "ord_hash", {
    orderId: "ord_hash",
    storeId: "s1",
    branchId: CHECKOUT_CONFIG_BRANCH,
    orderType: "takeaway",
    items: [{ productId: "p1", quantity: 1 }],
    expectedTotalPaise: 11_900,
  });
}

function markSent(attemptId = "attempt_hash", orderId = "ord_hash") {
  expect(
    beginCashSubmit({
      uid: UID,
      attemptId,
      orderId,
      expectedTotalPaise: 11_900,
      sessionNonce: "nonce_hash",
    }),
  ).not.toBeNull();
}

beforeEach(() => {
  localStorage.clear();
  clearPendingCashOrder();
  lockState.held = false;
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: {
      request: async (_key: string, optionsOrClaim: any, maybeClaim?: any) => {
        const options = maybeClaim ? optionsOrClaim : undefined;
        const claim = maybeClaim ?? optionsOrClaim;
        if (options?.ifAvailable && lockState.held) return null;
        lockState.held = true;
        try {
          return await claim();
        } finally {
          lockState.held = false;
        }
      },
    },
  });
  cash.createCashOrderOnServer.mockReset();
  service.getOrder.mockReset();
  cartRepo.calculateTotals.mockReset();
  cartRepo.calculateTotals.mockResolvedValue(ok({ subtotal: 100, grandTotal: 119 } as never));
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
  service.getOrder.mockResolvedValue(ok({ id: "ord_any" }));
  useStoreSelection.setState({
    activeStore: { id: "s1", name: "S" } as never,
    fulfillment: "takeaway",
  });
  useCheckoutStore.getState().reset();
  configureAuthUidSource({ getUid: () => UID, subscribe: () => () => {} });
});

describe("regression — cash basket hash (live vs stored)", () => {
  it("live and stored hashes match with an unbound quote + checkout-config branch", () => {
    liveCart("p1", 1);
    bindQuoteToAnotherStore();
    const stored = saveBranchBoundAttempt();

    const repo = new OrderRepository(service as never);
    const liveHash = repo.currentBasketHash();

    expect(liveHash).toBeTruthy();
    // The stored attempt carries the checkout-config-resolved branch on the
    // wire, but it is not part of the basket digest on either side.
    expect(stored.request.branchId).toBe(CHECKOUT_CONFIG_BRANCH);
    expect(basketHashOf({ ...BASE_BASKET, branchId: CHECKOUT_CONFIG_BRANCH })).toBe(liveHash);
    expect(stored.basketHash).toBe(liveHash);
    expect(cashAttemptMatchesBasket(stored, liveHash)).toBe(true);
    expect(repo.pendingCashAttempt()?.matchesBasket).toBe(true);
    expect(repo.pendingCashAttempt()?.record.basketHash).toBe(liveHash);
  });

  it("legacy stored hashes still match their own basket", () => {
    liveCart("p1", 1);
    bindQuoteToAnotherStore();
    saveBranchBoundAttempt();

    // Simulate a record persisted before `branchId` was excluded from the
    // digest: the stored value no longer string-equals the live hash.
    const key = scopedStorageKey(PENDING_CASH_ORDER_BASE_KEY, UID);
    const raw = JSON.parse(localStorage.getItem(key)!);
    raw.basketHash = "legacy-branch-included-digest";
    localStorage.setItem(key, JSON.stringify(raw));
    // An outcome-unknown (sent) legacy attempt: only recomputation from the
    // stored replay request can still recognise it as this basket.
    markSent();

    const record = readPendingCashOrder();
    expect(record?.basketHash).toBe("legacy-branch-included-digest");

    const repo = new OrderRepository(service as never);
    const liveHash = repo.currentBasketHash();
    expect(liveHash).toBeTruthy();
    expect(record!.basketHash).not.toBe(liveHash);
    // Recomputed from the stored request (branch still carried, not hashed).
    expect(basketHashOf(record!.request)).toBe(liveHash);
    expect(cashAttemptMatchesBasket(record!, liveHash)).toBe(true);
    expect(repo.pendingCashAttempt()?.matchesBasket).toBe(true);
  });

  it("rejects a different basket instead of replaying the stored attempt", async () => {
    saveBranchBoundAttempt();
    markSent();

    // The customer now has a genuinely different live basket.
    liveCart("p9", 2);
    const repo = new OrderRepository(service as never);
    const liveHash = repo.currentBasketHash();
    const record = readPendingCashOrder();
    expect(record?.orderId).toBe("ord_hash");

    expect(liveHash).toBe(
      basketHashOf({
        storeId: "s1",
        orderType: "takeaway",
        items: [{ productId: "p9", quantity: 2 }],
      }),
    );
    expect(record!.basketHash).not.toBe(liveHash);
    expect(cashAttemptMatchesBasket(record!, liveHash)).toBe(false);
    expect(repo.pendingCashAttempt()?.matchesBasket).toBe(false);

    const result = await repo.createCashOrder();
    expect(result).toMatchObject({ success: false, error: { code: "CASH_UNCERTAIN" } });
    expect(cash.createCashOrderOnServer).not.toHaveBeenCalled();
    // The outcome-unknown attempt is retained as evidence, not replaced.
    expect(readPendingCashOrder()?.orderId).toBe("ord_hash");
  });
});

describe("cash checkout without Web Locks", () => {
  it("proceeds to the server claim and still refuses a duplicate immediate submit", async () => {
    // Older browser / native shell: no Web Locks. The durable pre-POST claim
    // plus server idempotency are the protection, so checkout must proceed.
    Reflect.deleteProperty(navigator, "locks");
    liveCart("p1", 1);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    cash.createCashOrderOnServer.mockImplementation(async (request: { orderId: string }) => {
      await gate;
      return ok({
        orderId: request.orderId,
        replayed: false,
        paymentMethod: "cod",
        paymentChannel: "cash",
        cashDuePaise: 11_900,
        totals: {},
        status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
      });
    });

    const repo = new OrderRepository(service as never);
    service.getOrder.mockImplementation(async (id: string) => ok({ id }));
    // A quote bound to the live store keeps branch resolution local.
    useCheckoutStore.setState({
      checkoutFees: {
        status: "ready",
        orderType: "takeaway",
        packagingFee: 15,
        deliveryFee: 0,
        deliveryQuoteId: "q_cash",
        provider: "test",
        expiresAt: Date.now() + 3_600_000,
        storeId: "s1",
        branchId: "branch_live",
      },
    });
    const first = repo.createCashOrder();
    // The first POST is still in flight; a second tap must not start another.
    const second = await repo.createCashOrder();
    expect(second).toMatchObject({ success: false, error: { code: "CASH_BUSY" } });

    release();
    await first;
    // The lock-less path reached the server claim exactly once instead of
    // dead-ending on the missing Web Locks API.
    expect(cash.createCashOrderOnServer).toHaveBeenCalledTimes(1);
  });
});
