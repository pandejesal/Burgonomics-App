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
    expect(product.inStock).toBe(false);
  });

  it("honours an explicit true", () => {
    const product = mapProductDoc({ ...base, inStock: true }, "prod_x");
    expect(product.inStock).toBe(true);
    expect(product.unavailableReason).toBeUndefined();
  });

  it("honours an explicit false and keeps a supplied reason", () => {
    const product = mapProductDoc(
      { ...base, inStock: false, unavailableReason: "86'd by the kitchen" },
      "prod_x",
    );
    expect(product.inStock).toBe(false);
    expect(product.unavailableReason).toBe("86'd by the kitchen");
  });

  it("does not let a non-boolean truthy value masquerade as available", () => {
    // Boolean("false") === true was the trap; a bad writer must not create
    // sellable stock by writing a string.
    expect(mapProductDoc({ ...base, inStock: "false" }, "prod_x").inStock).toBe(false);
    expect(mapProductDoc({ ...base, inStock: "0" }, "prod_x").inStock).toBe(false);
    expect(mapProductDoc({ ...base, inStock: 1 }, "prod_x").inStock).toBe(false);
  });

  it("does not sell on isAvailable alone - the server never reads it (C5)", () => {
    // `isAvailable: true` without `inStock: true` is refused at Pay by all three
    // server creators, so it must not render as orderable either.
    expect(mapProductDoc({ ...base, isAvailable: true }, "prod_x").inStock).toBe(false);
    expect(mapProductDoc({ ...base, isAvailable: false }, "prod_x").inStock).toBe(false);
    expect(mapProductDoc({ ...base, isAvailable: "true" }, "prod_x").inStock).toBe(false);
  });

  it("prefers inStock over isAvailable when both are present", () => {
    expect(mapProductDoc({ ...base, inStock: false, isAvailable: true }, "prod_x").inStock).toBe(
      false,
    );
    expect(mapProductDoc({ ...base, inStock: true, isAvailable: false }, "prod_x").inStock).toBe(
      true,
    );
  });
});
