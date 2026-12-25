// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const menu = vi.hoisted(() => ({
  listProducts: vi.fn(),
  listCustomizations: vi.fn(),
}));

vi.mock("@/features/menu/repositories/MenuRepository", () => ({
  menuRepository: {
    listProducts: menu.listProducts,
    listCustomizations: menu.listCustomizations,
  },
}));

vi.mock("@/features/offers/repositories/OfferRepository", () => ({
  offerRepository: { apply: vi.fn(), remove: vi.fn() },
}));

import { useCartStore } from "@/features/cart/state/cartStore";
import { cartRepository } from "@/features/cart/repositories/CartRepository";
import type { CartLine, CartModifier } from "@/features/cart/models";
import type { CustomizationGroup, Product } from "@/features/menu/models";
import { mapProductDoc } from "@/features/menu/services/menuService";
import { useStoreSelection } from "@/features/stores/state/storeStore";

function makeModifier(overrides: Partial<CartModifier> = {}): CartModifier {
  return {
    groupId: "grp_addons",
    groupName: "Add-ons",
    optionId: "opt_cheese",
    name: "Extra Cheese",
    priceDelta: 40,
    ...overrides,
  };
}

function makeLine(overrides: Partial<CartLine> = {}): CartLine {
  return {
    lineId: "line_1",
    productId: "prod_burger",
    storeId: "store_1",
    name: "Classic Smash Burger",
    unitPrice: 239,
    price: 239,
    quantity: 1,
    modifiers: [makeModifier()],
    availability: "available",
    ...overrides,
  };
}

function makeProduct(
  overrides: Partial<Product> & { customizations?: CustomizationGroup[] } = {},
): Product {
  return {
    id: "prod_burger",
    categoryId: "cat_burgers",
    name: "Classic Smash Burger",
    price: 199,
    inStock: true,
    customizable: true,
    customizations: [
      {
        id: "grp_addons",
        name: "Add-ons",
        selection: "multi",
        required: false,
        options: [
          { id: "opt_cheese", name: "Extra Cheese", priceDelta: 40, outOfStock: false },
          { id: "opt_jalapeno", name: "Jalapenos", priceDelta: 25, outOfStock: false },
        ],
      },
    ],
    ...overrides,
  };
}

beforeEach(() => {
  menu.listProducts.mockReset();
  menu.listCustomizations.mockReset();
  window.localStorage.clear();
  useCartStore.getState().reset("store_1");
  useStoreSelection.setState({ fulfillment: "takeaway", activeStore: null });
});

afterEach(() => {
  window.localStorage.clear();
});

describe("H5 — cart modifier & customization revalidation", () => {
  it("(a) keeps unchanged modifiers valid with zero spurious price changes", () => {
    useCartStore.getState().addLine(makeLine());

    const res = useCartStore.getState().revalidateWithProducts([makeProduct()]);

    expect(res.changed).toBe(false);
    expect(res.messages).toHaveLength(0);
    const updated = useCartStore.getState().lines[0];
    expect(updated.availability).toBe("available");
    expect(updated.unitPrice).toBe(239);
    expect(updated.modifiers[0].priceDelta).toBe(40);
  });

  it("(b) detects changed add-on option price, updates unitPrice/total, and reports truthful price change", async () => {
    useCartStore.getState().addLine(makeLine({ quantity: 2, unitPrice: 239 }));

    const live = makeProduct({
      price: 199,
      customizations: [
        {
          id: "grp_addons",
          name: "Add-ons",
          selection: "multi",
          options: [{ id: "opt_cheese", name: "Extra Cheese", priceDelta: 65, outOfStock: false }],
        },
      ],
    });

    const res = useCartStore.getState().revalidateWithProducts([live]);

    expect(res.changed).toBe(true);
    expect(res.messages).toEqual(["Price for Classic Smash Burger updated from ₹239 to ₹264."]);
    const updated = useCartStore.getState().lines[0];
    expect(updated.availability).toBe("available");
    expect(updated.unitPrice).toBe(264);
    expect(updated.price).toBe(264);
    expect(updated.modifiers[0].priceDelta).toBe(65);

    const totals = await cartRepository.calculateTotals();
    expect(totals.success).toBe(true);
    if (totals.success) {
      expect(totals.data.subtotal).toBe(528);
    }

    // Re-running with the same live menu is idempotent.
    const second = useCartStore.getState().revalidateWithProducts([live]);
    expect(second.changed).toBe(false);
    expect(second.messages).toHaveLength(0);
  });

  it("(c) marks line unavailable when option is removed, out-of-stock, disabled, or missing optionId, and recovers when restocked", () => {
    // 1. Removed option
    useCartStore.getState().addLine(makeLine());
    let res = useCartStore.getState().revalidateWithProducts([
      makeProduct({
        customizations: [
          {
            id: "grp_addons",
            name: "Add-ons",
            selection: "multi",
            options: [{ id: "opt_other", name: "Olives", priceDelta: 30, outOfStock: false }],
          },
        ],
      }),
    ]);
    expect(res.changed).toBe(true);
    expect(useCartStore.getState().lines[0].availability).toBe("unavailable");
    expect(useCartStore.getState().lines[0].unavailableReason).toMatch(/no longer available/i);

    // 2. Out-of-stock via outOfStock: true
    useCartStore.getState().reset("store_1");
    useCartStore.getState().addLine(makeLine());
    res = useCartStore.getState().revalidateWithProducts([
      makeProduct({
        customizations: [
          {
            id: "grp_addons",
            name: "Add-ons",
            selection: "multi",
            options: [{ id: "opt_cheese", name: "Extra Cheese", priceDelta: 40, outOfStock: true }],
          },
        ],
      }),
    ]);
    expect(res.changed).toBe(true);
    expect(useCartStore.getState().lines[0].availability).toBe("unavailable");

    // Remains unavailable on subsequent check while still out of stock (does not falsely recover).
    const repeat = useCartStore.getState().revalidateWithProducts([
      makeProduct({
        customizations: [
          {
            id: "grp_addons",
            name: "Add-ons",
            selection: "multi",
            options: [{ id: "opt_cheese", name: "Extra Cheese", priceDelta: 40, outOfStock: true }],
          },
        ],
      }),
    ]);
    expect(repeat.changed).toBe(false);
    expect(useCartStore.getState().lines[0].availability).toBe("unavailable");

    // Recovers once the option is back in stock.
    const recovered = useCartStore.getState().revalidateWithProducts([makeProduct()]);
    expect(recovered.changed).toBe(true);
    expect(recovered.messages).toContain("Classic Smash Burger is back in stock.");
    expect(useCartStore.getState().lines[0].availability).toBe("available");
    expect(useCartStore.getState().lines[0].unavailableReason).toBeUndefined();

    // 3. Disabled / isAvailable:false / inStock:false (raw menu doc style)
    for (const badFlags of [
      { isAvailable: false },
      { inStock: false },
      { disabled: true },
    ] as const) {
      useCartStore.getState().reset("store_1");
      useCartStore.getState().addLine(makeLine());
      const flagRes = useCartStore.getState().revalidateWithProducts([
        makeProduct({
          customizations: [
            {
              id: "grp_addons",
              name: "Add-ons",
              selection: "multi",
              options: [
                {
                  id: "opt_cheese",
                  name: "Extra Cheese",
                  priceDelta: 40,
                  ...badFlags,
                } as unknown as CustomizationGroup["options"][number],
              ],
            },
          ],
        }),
      ]);
      expect(flagRes.changed).toBe(true);
      expect(useCartStore.getState().lines[0].availability).toBe("unavailable");
    }

    // 4. Missing optionId
    useCartStore.getState().reset("store_1");
    useCartStore.getState().addLine(makeLine({ modifiers: [makeModifier({ optionId: "" })] }));
    const missingIdRes = useCartStore.getState().revalidateWithProducts([makeProduct()]);
    expect(missingIdRes.changed).toBe(true);
    expect(useCartStore.getState().lines[0].availability).toBe("unavailable");
  });

  it("(d) handles base price + modifier delta both drifting together", () => {
    useCartStore.getState().addLine(
      makeLine({
        unitPrice: 264,
        modifiers: [
          makeModifier({ optionId: "opt_cheese", priceDelta: 40 }),
          makeModifier({ optionId: "opt_jalapeno", name: "Jalapenos", priceDelta: 25 }),
        ],
      }),
    );

    const drifted = makeProduct({
      price: 219,
      customizations: [
        {
          id: "grp_addons",
          name: "Add-ons",
          selection: "multi",
          options: [
            { id: "opt_cheese", name: "Extra Cheese", priceDelta: 55, outOfStock: false },
            { id: "opt_jalapeno", name: "Jalapenos", priceDelta: 35, outOfStock: false },
          ],
        },
      ],
    });

    const res = useCartStore.getState().revalidateWithProducts([drifted]);

    expect(res.changed).toBe(true);
    expect(res.messages).toEqual(["Price for Classic Smash Burger updated from ₹264 to ₹309."]);
    const updated = useCartStore.getState().lines[0];
    expect(updated.unitPrice).toBe(309);
    expect(updated.modifiers.map((m) => m.priceDelta)).toEqual([55, 35]);
    expect(updated.availability).toBe("available");
  });

  it("validateAndRefreshPriceLock fetches live customizations when omitted from listProducts and detects option drift", async () => {
    useCartStore.getState().addLine(makeLine({ unitPrice: 239 }));

    menu.listProducts.mockResolvedValueOnce({
      success: true,
      data: {
        items: [
          {
            id: "prod_burger",
            categoryId: "cat_burgers",
            name: "Classic Smash Burger",
            price: 199,
            inStock: true,
            customizable: true,
            // customizations omitted intentionally to exercise fallback fetch
          },
        ],
        page: 1,
        pageSize: 1000,
        total: 1,
      },
    });
    menu.listCustomizations.mockResolvedValueOnce({
      success: true,
      data: [
        {
          id: "grp_addons",
          name: "Add-ons",
          selection: "multi",
          options: [{ id: "opt_cheese", name: "Extra Cheese", priceDelta: 70, outOfStock: false }],
        },
      ],
    });

    const refresh = await cartRepository.validateAndRefreshPriceLock();

    expect(menu.listCustomizations).toHaveBeenCalledWith("prod_burger", "store_1");
    expect(refresh.success).toBe(true);
    if (refresh.success) {
      expect(refresh.data.revalidated).toBe(true);
      expect(refresh.data.messages).toEqual([
        "Price for Classic Smash Burger updated from ₹239 to ₹269.",
      ]);
    }
    expect(useCartStore.getState().lines[0].unitPrice).toBe(269);
  });

  it("menuService.mapProductDoc preserves customizations and maps isAvailable/inStock/disabled flags", () => {
    const mapped = mapProductDoc(
      {
        name: "Classic Smash Burger",
        price: 199,
        inStock: true,
        customizations: [
          {
            id: "grp_addons",
            name: "Add-ons",
            options: [
              { id: "opt_ok", name: "Cheese", price: 40, isAvailable: true },
              { id: "opt_86", name: "Avocado", price: 60, inStock: false },
              { id: "opt_dis", name: "Truffle", price: 80, disabled: true },
              { optionId: "opt_alias", name: "Bacon", price: 50, isAvailable: false },
            ],
          },
        ],
      },
      "prod_burger",
    );

    expect(mapped).not.toBeNull();
    expect(mapped?.customizations).toHaveLength(1);
    expect(mapped?.customizations?.[0].options).toEqual([
      expect.objectContaining({ id: "opt_ok", priceDelta: 40, outOfStock: false }),
      expect.objectContaining({ id: "opt_86", priceDelta: 60, outOfStock: true }),
      expect.objectContaining({ id: "opt_dis", priceDelta: 80, outOfStock: true }),
      expect.objectContaining({ id: "opt_alias", priceDelta: 50, outOfStock: true }),
    ]);
  });
});
