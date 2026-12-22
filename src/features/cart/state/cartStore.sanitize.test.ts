/** @vitest-environment jsdom */
/**
 * Persisted `burg.cart` sanitization on EVERY rehydrate path (same-version
 * `merge` as well as older `migrate`): malformed lines, modifiers, prices,
 * quantities and promos are scrubbed/dropped fail-closed.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { configureAuthUidSource } from "@/features/auth/utils/scopedPersistence";
import { useCartStore } from "./cartStore";

let currentUid: string | null = "u1";
configureAuthUidSource({
  getUid: () => currentUid,
  subscribe: () => () => {},
});

const validLine = {
  lineId: "l1",
  productId: "prod_1",
  storeId: "s1",
  name: "Burger",
  unitPrice: 199,
  price: 199,
  quantity: 2,
  modifiers: [
    { groupId: "size", groupName: "Size", optionId: "large", name: "Large", priceDelta: 40 },
  ],
  availability: "available",
  notes: "no onions",
};

async function rehydrateCart(state: Record<string, unknown>, version = 6) {
  useCartStore.getState().clear();
  window.localStorage.setItem("burg.cart", JSON.stringify({ state, version }));
  await useCartStore.persist.rehydrate();
}

beforeEach(() => {
  currentUid = "u1";
  window.localStorage.clear();
  useCartStore.getState().clear();
});

describe("burg.cart same-version (v6) rehydrate sanitization", () => {
  it("drops malformed lines and modifiers and scrubs oversized promo/lock", async () => {
    await rehydrateCart({
      storeId: "s1",
      lines: [
        validLine,
        { ...validLine, lineId: "bad_price_string", unitPrice: "199" },
        { ...validLine, lineId: "bad_price_negative", unitPrice: -1 },
        { ...validLine, lineId: "bad_quantity", quantity: 1000 },
        { ...validLine, lineId: "bad_quantity_float", quantity: 1.5 },
        { ...validLine, lineId: "bad_quantity_string", quantity: "1" },
        {
          ...validLine,
          lineId: "bad_modifier_delta",
          modifiers: [{ groupId: "size", optionId: "large", priceDelta: "40" }],
        },
        {
          ...validLine,
          lineId: "bad_modifiers_shape",
          modifiers: "not-an-array",
        },
      ],
      promo: { code: "HACK", discount: 999999 },
      priceLockExpiresAt: "soon",
      authoringUid: "u1",
    });

    const state = useCartStore.getState();
    expect(state.lines.map((l) => l.lineId)).toEqual(["l1"]);
    expect(state.lines[0].unitPrice).toBe(199);
    expect(state.lines[0].quantity).toBe(2);
    expect(state.lines[0].modifiers).toHaveLength(1);
    expect(state.lines[0].modifiers[0].priceDelta).toBe(40);
    expect(state.promo).toBeNull();
    expect(state.priceLockExpiresAt).toBeNull();
    expect(state.status).toBe("ready");
  });

  it("keeps a valid shaped promo and valid modifiers, normalizing only safe fields", async () => {
    await rehydrateCart({
      storeId: "s1",
      lines: [validLine],
      promo: { code: "SAVE10", discount: 50, description: "Ten off" },
      priceLockExpiresAt: Date.now() + 60_000,
      authoringUid: "u1",
    });

    const state = useCartStore.getState();
    expect(state.lines).toHaveLength(1);
    expect(state.lines[0]).toMatchObject({
      lineId: "l1",
      productId: "prod_1",
      storeId: "s1",
      unitPrice: 199,
      quantity: 2,
      notes: "no onions",
    });
    expect(state.promo).toMatchObject({ code: "SAVE10", discount: 50, description: "Ten off" });
    expect(state.priceLockExpiresAt).toBeGreaterThan(Date.now());
  });

  it("rejects string-coerced promo discounts and malformed promo shapes", async () => {
    for (const promo of [
      { code: "SAVE10", discount: "50" },
      { code: "", discount: 50 },
      { code: "SAVE10", discount: -5 },
      { code: "SAVE10", discount: Number.NaN },
      "SAVE10",
    ]) {
      await rehydrateCart({
        storeId: "s1",
        lines: [validLine],
        promo,
        authoringUid: "u1",
      });
      expect(useCartStore.getState().promo).toBeNull();
    }
  });

  it("drops persisted lines from another outlet and duplicate line ids", async () => {
    await rehydrateCart({
      storeId: "s1",
      lines: [
        validLine,
        { ...validLine, lineId: "other_outlet", storeId: "s2" },
        { ...validLine, lineId: "l1", quantity: 9 },
        { ...validLine, lineId: "legacy_missing_store", storeId: "" },
      ],
      authoringUid: "u1",
    });

    const state = useCartStore.getState();
    expect(state.lines.map((l) => l.lineId)).toEqual(["l1", "legacy_missing_store"]);
    expect(state.lines[1].storeId).toBe("s1");
    expect(state.lines[0].quantity).toBe(2);
  });

  it("derives one outlet when a corrupt payload omitted the cart storeId", async () => {
    await rehydrateCart({
      storeId: null,
      lines: [
        { ...validLine, lineId: "l1", storeId: "s1" },
        { ...validLine, lineId: "l2", storeId: "s2" },
        { ...validLine, lineId: "l3", storeId: "" },
      ],
      authoringUid: "u1",
    });

    const state = useCartStore.getState();
    expect(state.storeId).toBe("s1");
    expect(state.lines.map((l) => l.lineId)).toEqual(["l1", "l3"]);
    expect(state.lines.every((l) => l.storeId === "s1")).toBe(true);
  });

  it("accepts omitted modifier priceDelta as 0 and CartModifier[] customizations", async () => {
    await rehydrateCart({
      storeId: "s1",
      lines: [
        {
          ...validLine,
          lineId: "legacy_delta",
          // Legacy/undefined modifier delta is valid no-surcharge in the live cart.
          modifiers: [{ groupId: "size", groupName: "Size", optionId: "large", name: "Large" }],
          // The models union allows CartModifier[] customizations (no price key).
          customizations: [
            {
              groupId: "addon",
              groupName: "Add-ons",
              optionId: "cheese",
              name: "Cheese",
              priceDelta: 20,
            },
          ],
        },
      ],
      authoringUid: "u1",
    });

    const state = useCartStore.getState();
    expect(state.lines).toHaveLength(1);
    expect(state.lines[0].modifiers[0].priceDelta).toBe(0);
    expect(state.lines[0].customizations).toEqual([
      {
        groupId: "addon",
        groupName: "Add-ons",
        optionId: "cheese",
        name: "Cheese",
        priceDelta: 20,
      },
    ]);
  });
});

describe("burg.cart migrate path uses the same sanitizer", () => {
  it("sanitizes malformed lines on a legacy version payload and scrubs pre-v5 promos", async () => {
    await rehydrateCart(
      {
        storeId: "s1",
        lines: [
          validLine,
          { ...validLine, lineId: "bad", unitPrice: "free", quantity: "999" },
          {
            ...validLine,
            lineId: "bad_mod",
            modifiers: [{ groupId: "size", optionId: "large", priceDelta: Number.NaN }],
          },
        ],
        promo: { code: "SAVE10", discount: 50 },
        priceLockExpiresAt: 12345,
        authoringUid: "u1",
      },
      3,
    );

    const state = useCartStore.getState();
    expect(state.lines.map((l) => l.lineId)).toEqual(["l1"]);
    expect(state.promo).toBeNull();
    expect(state.priceLockExpiresAt).toBe(12345);
  });
});
