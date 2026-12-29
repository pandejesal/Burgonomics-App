// @vitest-environment jsdom
/**
 * Distinct-line cap on `cartStore.addLine` (server `createOnlineDraft` and
 * coupon quote schema both cap `items` at `max(100)`):
 *  - the 100th distinct line succeeds;
 *  - the 101st NEW distinct line is refused, does not mutate basket/lock/epoch,
 *    sets store `error` AND fires an error toast so a `void` action never
 *    fails silently;
 *  - merging quantity into an existing line / `updateQuantity` still works at
 *    100 distinct lines (and still clamps line quantity to 99).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import type { CartLine } from "@/features/cart/models";
import { CART_FULL_MESSAGE, MAX_CART_LINES, useCartStore } from "./cartStore";

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), info: vi.fn() }),
}));

const toastError = vi.mocked(toast.error);

function makeLine(index: number, partial: Partial<CartLine> = {}): CartLine {
  return {
    lineId: `line_${index}`,
    productId: `prod_${index}`,
    storeId: "store_a",
    name: `Burger ${index}`,
    unitPrice: 100,
    price: 100,
    quantity: 1,
    modifiers: [],
    availability: "available",
    ...partial,
  };
}

beforeEach(() => {
  useCartStore.getState().clear();
  vi.clearAllMocks();
});

describe("cartStore distinct-line cap (MAX_CART_LINES)", () => {
  it("exports MAX_CART_LINES = 100 matching the server draft/coupon cap", () => {
    expect(MAX_CART_LINES).toBe(100);
    expect(CART_FULL_MESSAGE).toBe(
      "Cart is full (100 items max) — remove an item before adding another.",
    );
  });

  it("allows the 100th distinct line and refuses the 101st with store error + toast, leaving basket untouched", () => {
    for (let i = 1; i <= 99; i += 1) {
      useCartStore.getState().addLine(makeLine(i));
    }
    expect(useCartStore.getState().lines).toHaveLength(99);

    // 100th distinct line still succeeds and clears any prior error.
    useCartStore.getState().addLine(makeLine(100));
    const atCap = useCartStore.getState();
    expect(atCap.lines).toHaveLength(100);
    expect(atCap.lines[99]?.productId).toBe("prod_100");
    expect(atCap.error).toBeNull();

    const epochAtCap = atCap.basketEpoch;
    const lockAtCap = atCap.priceLockExpiresAt;

    // 101st NEW distinct line is refused without throwing and without changing
    // the basket, status, or price lock.
    const returned = useCartStore.getState().addLine(makeLine(101));
    expect(returned).toBeUndefined();
    const afterRefusal = useCartStore.getState();
    expect(afterRefusal.lines).toHaveLength(100);
    expect(afterRefusal.lines.some((l) => l.productId === "prod_101")).toBe(false);
    expect(afterRefusal.basketEpoch).toBe(epochAtCap);
    expect(afterRefusal.priceLockExpiresAt).toBe(lockAtCap);
    expect(afterRefusal.status).toBe("ready");
    expect(afterRefusal.storeId).toBe("store_a");
    expect(afterRefusal.error).toBe(CART_FULL_MESSAGE);
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(toastError).toHaveBeenCalledWith(CART_FULL_MESSAGE, {
      id: "cart-line-limit",
    });

    // A different customization signature on an existing product is ALSO a
    // new distinct line and is refused at the cap.
    useCartStore.getState().addLine(
      makeLine(101, {
        notes: "extra spicy",
        modifiers: [
          { groupId: "s", groupName: "Sauce", optionId: "spicy", name: "Spicy", priceDelta: 20 },
        ],
      }),
    );
    expect(useCartStore.getState().lines).toHaveLength(100);
    expect(afterRefusal.basketEpoch).toBe(epochAtCap);
  });

  it("still merges into existing lines and updates quantity while at 100 lines", () => {
    for (let i = 1; i <= 100; i += 1) {
      useCartStore.getState().addLine(makeLine(i));
    }
    // First put a refusal message on `error` so we verify an allowed merge clears it.
    useCartStore.getState().addLine(makeLine(999));
    expect(useCartStore.getState().error).toBe(CART_FULL_MESSAGE);
    toastError.mockClear();

    // Incoming different lineId, identical signature -> merge into existing row.
    useCartStore.getState().addLine(
      makeLine(500, {
        lineId: "incoming_merge_id",
        productId: "prod_1",
        name: "Burger 1",
        quantity: 2,
      }),
    );
    let state = useCartStore.getState();
    expect(state.lines).toHaveLength(100);
    expect(state.lines[0]?.lineId).toBe("line_1");
    expect(state.lines[0]?.quantity).toBe(3);
    expect(state.error).toBeNull();
    expect(toastError).not.toHaveBeenCalled();

    // Existing quantity still clamps at 99 per line even at 100 lines.
    useCartStore
      .getState()
      .addLine(makeLine(501, { lineId: "incoming_2", productId: "prod_1", quantity: 99 }));
    expect(useCartStore.getState().lines[0]?.quantity).toBe(99);

    // updateQuantity on an existing row is unaffected by the distinct-line cap.
    useCartStore.getState().updateQuantity("line_2", 5);
    state = useCartStore.getState();
    expect(state.lines).toHaveLength(100);
    expect(state.lines[1]?.quantity).toBe(5);
  });

  it("cross-store refusal still takes precedence over the full-cart notice", () => {
    for (let i = 1; i <= 100; i += 1) {
      useCartStore.getState().addLine(makeLine(i));
    }
    useCartStore.getState().addLine(makeLine(101, { storeId: "store_b" }));
    expect(useCartStore.getState().error).toBe("Cart belongs to a different store.");
    expect(toastError).not.toHaveBeenCalled();
    expect(useCartStore.getState().lines).toHaveLength(100);
  });
});
