// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/features/offers/repositories/OfferRepository", () => ({
  offerRepository: { apply: vi.fn(), remove: vi.fn() },
}));

import { cartRepository } from "@/features/cart/repositories/CartRepository";
import { useCartStore } from "@/features/cart/state/cartStore";
import type { CartLine, CartModifier } from "@/features/cart/models";

type Customizations = NonNullable<CartLine["customizations"]>;

function makeLine(partial: Partial<CartLine> = {}): CartLine {
  const unitPrice = partial.unitPrice ?? 100;
  return {
    lineId: partial.lineId ?? `line_${Math.random().toString(36).slice(2)}`,
    productId: "prod_1",
    storeId: "store_a",
    name: "Burger",
    unitPrice,
    price: unitPrice,
    quantity: 1,
    modifiers: [],
    availability: "available",
    ...partial,
  };
}

function makeMod(optionId: string, priceDelta = 10): CartModifier {
  return {
    groupId: "extras",
    groupName: "Extras",
    optionId,
    name: optionId.toUpperCase(),
    priceDelta,
  };
}

beforeEach(() => {
  useCartStore.getState().clear();
});

describe("signatureOf customizations — distinct customizations never merge or lose data", () => {
  it("keeps display-shaped customizations apart and preserves each line's price", () => {
    const customA: Customizations = [
      { groupName: "Sauce", optionName: "Peri Peri", name: "Peri Peri", price: 20 },
    ];
    const customB: Customizations = [
      { groupName: "Sauce", optionName: "Cheese Dip", name: "Cheese Dip", price: 40 },
    ];

    useCartStore
      .getState()
      .addLine(makeLine({ lineId: "a", unitPrice: 120, customizations: customA }));
    useCartStore
      .getState()
      .addLine(makeLine({ lineId: "b", unitPrice: 140, customizations: customB }));

    const { lines } = useCartStore.getState();
    expect(lines).toHaveLength(2);
    expect(lines.map((l) => l.customizations)).toEqual([customA, customB]);
    expect(lines.map((l) => l.unitPrice)).toEqual([120, 140]);
    expect(lines.map((l) => l.quantity)).toEqual([1, 1]);
  });

  it("keeps CartModifier-shaped customizations apart when modifiers[] is empty", () => {
    useCartStore
      .getState()
      .addLine(makeLine({ lineId: "a", customizations: [makeMod("opt_a", 15)] as Customizations }));
    useCartStore
      .getState()
      .addLine(makeLine({ lineId: "b", customizations: [makeMod("opt_b", 25)] as Customizations }));

    expect(useCartStore.getState().lines).toHaveLength(2);
    expect(useCartStore.getState().lines[0].customizations).toEqual([makeMod("opt_a", 15)]);
    expect(useCartStore.getState().lines[1].customizations).toEqual([makeMod("opt_b", 25)]);
  });

  it("merges identical customizations regardless of selection order and keeps existing customizations", () => {
    const first: Customizations = [
      { groupName: "Sauce", optionName: "BBQ", price: 20 },
      { groupName: "Topping", optionName: "Jalapeno", price: 15 },
    ];
    const reordered: Customizations = [
      { groupName: "Topping", optionName: "Jalapeno", price: 15 },
      { groupName: "Sauce", optionName: "BBQ", price: 20 },
    ];

    useCartStore
      .getState()
      .addLine(makeLine({ lineId: "orig", quantity: 2, customizations: first }));
    useCartStore
      .getState()
      .addLine(makeLine({ lineId: "incoming", quantity: 3, customizations: reordered }));

    const { lines } = useCartStore.getState();
    expect(lines).toHaveLength(1);
    expect(lines[0].lineId).toBe("orig");
    expect(lines[0].quantity).toBe(5);
    expect(lines[0].customizations).toEqual(first);
  });

  it("handles malformed customization entries without throwing", () => {
    const weird = [
      null,
      undefined,
      42,
      "cheese",
      {},
      { groupName: 7, price: "free" },
      { groupId: "g", optionId: "o", priceDelta: 10 },
    ] as unknown as Customizations;

    expect(() => {
      useCartStore.getState().addLine(makeLine({ lineId: "w1", customizations: weird }));
      useCartStore
        .getState()
        .addLine(
          makeLine({ lineId: "w2", customizations: [...weird].reverse() as Customizations }),
        );
    }).not.toThrow();

    const { lines } = useCartStore.getState();
    expect(lines).toHaveLength(1);
    expect(lines[0].quantity).toBe(2);
  });
});

describe("addLine cross-store guard — never mix storeIds inside lines", () => {
  it("refuses store B when s.storeId is null but existing lines belong to store A", () => {
    const storeALine = makeLine({ lineId: "a1", storeId: "store_a" });
    useCartStore.setState({
      lines: [storeALine],
      storeId: null,
      status: "ready",
      error: null,
    });

    useCartStore
      .getState()
      .addLine(makeLine({ lineId: "b1", storeId: "store_b", productId: "prod_b" }));

    const state = useCartStore.getState();
    expect(state.lines).toHaveLength(1);
    expect(state.lines[0]).toMatchObject({ lineId: "a1", storeId: "store_a" });
    expect(state.storeId).toBeNull();
    expect(state.error).toBe("Cart belongs to a different store.");
  });

  it("allows store A items when s.storeId is null and lines belong to store A, stamping storeId", () => {
    useCartStore.setState({
      lines: [makeLine({ lineId: "a1", storeId: "store_a" })],
      storeId: null,
    });

    useCartStore
      .getState()
      .addLine(makeLine({ lineId: "a2", storeId: "store_a", productId: "prod_2" }));

    const state = useCartStore.getState();
    expect(state.lines).toHaveLength(2);
    expect(state.storeId).toBe("store_a");
    expect(state.error).toBeNull();
  });

  it("still permits store B after an explicit clear/reset wipes the old store's lines", () => {
    useCartStore.getState().addLine(makeLine({ lineId: "a1", storeId: "store_a" }));
    useCartStore.getState().reset("store_b");
    useCartStore
      .getState()
      .addLine(makeLine({ lineId: "b1", storeId: "store_b", productId: "prod_b" }));

    const state = useCartStore.getState();
    expect(state.lines).toHaveLength(1);
    expect(state.lines[0].storeId).toBe("store_b");
    expect(state.storeId).toBe("store_b");
  });
});

describe("CartRepository.addItem — returns the stored (possibly merged) line", () => {
  it("returns the original lineId and total quantity when an identical item merges", async () => {
    const input = {
      storeId: "store_a",
      productId: "prod_1",
      name: "Burger",
      unitPrice: 100,
      quantity: 2,
      modifiers: [makeMod("opt_1", 10)],
    };

    const first = await cartRepository.addItem(input);
    const second = await cartRepository.addItem({ ...input, quantity: 3 });

    expect(first.success).toBe(true);
    expect(second.success).toBe(true);
    if (!first.success || !second.success) return;

    expect(second.data.lineId).toBe(first.data.lineId);
    expect(second.data.quantity).toBe(5);

    const { lines } = useCartStore.getState();
    expect(lines).toHaveLength(1);
    expect(lines[0].lineId).toBe(first.data.lineId);
    expect(lines[0].quantity).toBe(5);
    expect(second.data).toEqual(lines[0]);
  });

  it("returns distinct lines when modifiers or notes differ", async () => {
    const base = {
      storeId: "store_a",
      productId: "prod_1",
      name: "Burger",
      unitPrice: 100,
      quantity: 1,
    };

    const a = await cartRepository.addItem({ ...base, notes: "no onion" });
    const b = await cartRepository.addItem({ ...base, notes: "extra spicy" });

    expect(a.success && b.success).toBe(true);
    if (!a.success || !b.success) return;
    expect(b.data.lineId).not.toBe(a.data.lineId);
    expect(useCartStore.getState().lines).toHaveLength(2);
  });
});
