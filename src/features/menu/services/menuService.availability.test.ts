import { describe, it, expect } from "vitest";
import { mapProductDoc } from "./menuService";

/**
 * Availability is shared with the server MONEY-TIME gate: only an explicit
 * `inStock === true` is sellable (`pricing.engine.ts` priceLines,
 * `createOnlineDraft.ts`, `createCashOrder.ts` all refuse anything else with
 * ITEM_UNAVAILABLE).
 *
 * C5 (session 20261129): this file used to pin "a doc with no availability
 * signal is sellable (server parity)". The parity claim was true only of the
 * reuse probe; every fresh checkout prices through the strict gate. A doc with
 * no `inStock` was therefore shown, added and then refused at Pay, after the
 * customer had chosen a slot. The client now shows it as unavailable - the same
 * answer the server gives, but before the cart rather than after it. A legacy
 * row that should be sellable needs `inStock: true` written (data fix), not a
 * client that promises what the server will refuse.
 */
describe("mapProductDoc availability mapping (consumer of the Petpooja sync)", () => {
  const base = { name: "Test Item", price: 199 };

  it("presents a doc with no inStock as unavailable, exactly as the server prices it (C5)", () => {
    const product = mapProductDoc({ ...base }, "prod_x");
    expect(product).not.toBeNull();
    expect(product!.inStock).toBe(false);
  });

  it("honours an explicit true", () => {
    const product = mapProductDoc({ ...base, inStock: true }, "prod_x");
    expect(product).not.toBeNull();
    expect(product!.inStock).toBe(true);
    expect(product!.unavailableReason).toBeUndefined();
  });

  it("honours an explicit false and keeps a supplied reason", () => {
    const product = mapProductDoc(
      { ...base, inStock: false, unavailableReason: "86'd by the kitchen" },
      "prod_x",
    );
    expect(product).not.toBeNull();
    expect(product!.inStock).toBe(false);
    expect(product!.unavailableReason).toBe("86'd by the kitchen");
  });

  it("does not let a non-boolean truthy value masquerade as available", () => {
    // Boolean("false") === true was the trap; a bad writer must not create
    // sellable stock by writing a string.
    expect(mapProductDoc({ ...base, inStock: "false" }, "prod_x")!.inStock).toBe(false);
    expect(mapProductDoc({ ...base, inStock: "0" }, "prod_x")!.inStock).toBe(false);
    expect(mapProductDoc({ ...base, inStock: 1 }, "prod_x")!.inStock).toBe(false);
  });

  it("does not sell on isAvailable alone - the server requires inStock (C5)", () => {
    // `isAvailable: true` without `inStock: true` is refused at Pay by all three
    // server creators, so it must not render as orderable either.
    expect(mapProductDoc({ ...base, isAvailable: true }, "prod_x")!.inStock).toBe(false);
    expect(mapProductDoc({ ...base, isAvailable: false }, "prod_x")!.inStock).toBe(false);
    expect(mapProductDoc({ ...base, isAvailable: "true" }, "prod_x")!.inStock).toBe(false);
  });

  it("refuses any sibling false even when inStock is true", () => {
    // The server gate ANDs the triplet; the menu must not promise otherwise.
    expect(mapProductDoc({ ...base, inStock: false, isAvailable: true }, "prod_x")!.inStock).toBe(
      false,
    );
    expect(mapProductDoc({ ...base, inStock: true, isAvailable: false }, "prod_x")!.inStock).toBe(
      false,
    );
    expect(mapProductDoc({ ...base, inStock: true, available: false }, "prod_x")!.inStock).toBe(
      false,
    );
    expect(
      mapProductDoc({ ...base, inStock: true, priceAvailable: false }, "prod_x")!.inStock,
    ).toBe(false);
    expect(mapProductDoc({ ...base, inStock: true }, "prod_x")!.inStock).toBe(true);
  });
});

/**
 * Price/name gate: the menu may only advertise an item the money-time gate can
 * actually sell. An unnamed doc or a missing/garbage price used to map to
 * `name: "Product"` and `price: 0` — a sellable "Free" item that put a ₹0 line
 * in the cart. Such rows are excluded (null), never rendered at ₹0.
 */
describe("mapProductDoc price and name gate", () => {
  it("excludes docs with no usable name or no finite price above zero", () => {
    expect(mapProductDoc({}, "prod_x")).toBeNull();
    expect(mapProductDoc({ price: 199 }, "prod_x")).toBeNull();
    expect(mapProductDoc({ name: "   ", price: 199 }, "prod_x")).toBeNull();
    expect(mapProductDoc({ name: "Ghost" }, "prod_x")).toBeNull();
    expect(mapProductDoc({ name: "Ghost", price: "abc" }, "prod_x")).toBeNull();
    expect(mapProductDoc({ name: "Ghost", price: 0 }, "prod_x")).toBeNull();
    expect(mapProductDoc({ name: "Ghost", price: -5 }, "prod_x")).toBeNull();
    expect(mapProductDoc({ name: "Ghost", price: Number.NaN }, "prod_x")).toBeNull();
    expect(mapProductDoc({ name: "Ghost", price: Number.POSITIVE_INFINITY }, "prod_x")).toBeNull();
  });

  it("maps a real catalogue row and accepts a numeric string price", () => {
    const product = mapProductDoc({ name: "Real Item", price: "249.5" }, "prod_x");
    expect(product).not.toBeNull();
    expect(product!.name).toBe("Real Item");
    expect(product!.price).toBe(249.5);
  });
});
