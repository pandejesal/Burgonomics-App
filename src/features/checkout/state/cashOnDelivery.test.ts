import { describe, expect, it } from "vitest";
import {
  DEFAULT_CASH_ON_DELIVERY,
  cashOnDeliveryAvailability,
  type CheckoutFeesState,
  type CheckoutOrderType,
} from "@/features/checkout/state/checkoutFeesTypes";
import {
  parseCashOnDelivery,
  parseCheckoutFees,
} from "@/features/checkout/services/deliveryQuoteService";

/**
 * Owner decision 2026-11-26: DELIVERY is paid online only (Razorpay). No cash
 * at the doorstep for either courier, whatever an older quote or a restored
 * selection says.
 *
 * Owner decision 2026-11-30: counter cash is fail-closed. Dine-in and takeaway
 * are payable at the counter ONLY when the quote is ready and the server
 * explicitly answers `cashOnDelivery.enabled === true` within its ceiling. An
 * unknown quote or a missing field is never permission to collect cash.
 */
const ready = (
  cashOnDelivery?: { enabled: boolean; maxOrderValuePaise: number | null },
  orderType: CheckoutOrderType = "takeaway",
) =>
  ({
    status: "ready",
    orderType,
    packagingFee: 15,
    deliveryFee: orderType === "delivery" ? 40 : 0,
    deliveryQuoteId: orderType === "delivery" ? "dfq_1" : null,
    provider: orderType === "delivery" ? "borzo" : null,
    expiresAt: orderType === "delivery" ? Date.now() + 60_000 : null,
    ...(cashOnDelivery ? { cashOnDelivery } : {}),
  }) as CheckoutFeesState;

describe("cashOnDeliveryAvailability", () => {
  it("refuses delivery cash in every quote state, including the old offline fallback", () => {
    const unsettled: CheckoutFeesState[] = [
      { status: "loading" },
      { status: "idle" },
      { status: "error", code: null },
      {
        status: "unserviceable",
        packagingFee: 0,
        reason: null,
        message: "Delivery isn't available to this address",
      },
    ];
    for (const state of unsettled) {
      const result = cashOnDeliveryAvailability(state, 11500, "delivery");
      expect(result.allowed).toBe(false);
      expect(result.reason ?? "").toContain("paid online only");
    }
  });

  it("refuses delivery cash with a legacy branch flag on and no ceiling", () => {
    const result = cashOnDeliveryAvailability(
      ready({ enabled: true, maxOrderValuePaise: null }, "delivery"),
      11500,
      "delivery",
    );
    expect(result.allowed).toBe(false);
    expect(result.reason ?? "").toContain("paid online only");
  });

  it("refuses delivery cash at any bill size, even above a legacy ceiling", () => {
    const result = cashOnDeliveryAvailability(
      ready({ enabled: true, maxOrderValuePaise: 10000 }, "delivery"),
      11500,
      "delivery",
    );
    expect(result.allowed).toBe(false);
    expect(result.reason ?? "").toContain("paid online only");
    expect(result.reason ?? "").not.toContain("₹100");
  });

  it("refuses counter cash while the quote is unknown (fail-closed)", () => {
    for (const state of [
      { status: "loading" },
      { status: "idle" },
      { status: "error", code: null },
    ] as CheckoutFeesState[]) {
      const availability = cashOnDeliveryAvailability(state, 11500, "takeaway");
      expect(availability.allowed).toBe(false);
      expect(availability.reason ?? "").toContain("not been confirmed");
    }
    expect(cashOnDeliveryAvailability({ status: "idle" }, null, "dinein").allowed).toBe(false);
  });

  it("allows counter cash when the branch has it on and the bill is under the ceiling", () => {
    expect(
      cashOnDeliveryAvailability(
        ready({ enabled: true, maxOrderValuePaise: 500000 }, "takeaway"),
        11500,
        "takeaway",
      ),
    ).toEqual({ allowed: true, reason: null });
  });

  it("refuses counter cash when the branch has it off", () => {
    const off = cashOnDeliveryAvailability(
      ready({ enabled: false, maxOrderValuePaise: null }, "takeaway"),
      11500,
      "takeaway",
    );
    expect(off.allowed).toBe(false);
    expect(off.reason ?? "").toContain("not available at this outlet");
  });

  it("refuses counter cash above the branch ceiling", () => {
    const capped = cashOnDeliveryAvailability(
      ready({ enabled: true, maxOrderValuePaise: 10000 }, "dinein"),
      11500,
      "dinein",
    );
    expect(capped.allowed).toBe(false);
    expect(capped.reason ?? "").toContain("₹100");
  });

  it("refuses counter cash when the ready quote omits the field (fail-closed)", () => {
    expect(DEFAULT_CASH_ON_DELIVERY).toEqual({ enabled: false, maxOrderValuePaise: null });
    const missing = cashOnDeliveryAvailability(ready(undefined, "takeaway"), 11500, "takeaway");
    expect(missing.allowed).toBe(false);
    expect(missing.reason ?? "").toContain("not been confirmed");
  });

  it("refuses cash when fulfillment is null or unknown instead of falling through", () => {
    const enabled = ready({ enabled: true, maxOrderValuePaise: null }, "takeaway");

    // A missing mode is not a counter order; it must not skip the guard.
    const missingMode = cashOnDeliveryAvailability(enabled, 11500, null);
    expect(missingMode.allowed).toBe(false);
    expect(missingMode.reason ?? "").toContain("takeaway and dine-in");

    // An unrecognised mode (future/legacy value) is refused the same way.
    for (const mode of ["pickup", "", "TAKEAWAY"] as unknown as CheckoutOrderType[]) {
      const result = cashOnDeliveryAvailability(enabled, 11500, mode);
      expect(result.allowed, `mode ${String(mode)}`).toBe(false);
      expect(result.reason ?? "").toContain("takeaway and dine-in");
    }

    // Refused even before the quote is ready — the mode alone is decisive.
    expect(cashOnDeliveryAvailability({ status: "loading" }, 11500, null).allowed).toBe(false);
  });

  it("refuses a capped branch when the bill is unknown, instead of skipping the ceiling", () => {
    const capped = ready({ enabled: true, maxOrderValuePaise: 10000 }, "takeaway");
    for (const bill of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
      const result = cashOnDeliveryAvailability(capped, bill as number | null, "takeaway");
      expect(result.allowed, `bill ${String(bill)}`).toBe(false);
      expect(result.reason ?? "").toContain("order total is not available");
    }

    // Dine-in gets the same answer: the ceiling cannot be checked either way.
    expect(
      cashOnDeliveryAvailability(
        ready({ enabled: true, maxOrderValuePaise: 10000 }, "dinein"),
        null,
        "dinein",
      ).allowed,
    ).toBe(false);
  });

  it("still allows enabled cash with no ceiling, whatever the bill state", () => {
    const uncapped = ready({ enabled: true, maxOrderValuePaise: null }, "takeaway");
    expect(cashOnDeliveryAvailability(uncapped, 11500, "takeaway")).toEqual({
      allowed: true,
      reason: null,
    });
    expect(cashOnDeliveryAvailability(uncapped, null, "takeaway")).toEqual({
      allowed: true,
      reason: null,
    });
    expect(
      cashOnDeliveryAvailability(
        ready({ enabled: true, maxOrderValuePaise: null }, "dinein"),
        999999,
        "dinein",
      ),
    ).toEqual({ allowed: true, reason: null });

    // A capped branch under its ceiling is still allowed.
    expect(
      cashOnDeliveryAvailability(
        ready({ enabled: true, maxOrderValuePaise: 10000 }, "takeaway"),
        10000,
        "takeaway",
      ),
    ).toEqual({ allowed: true, reason: null });
  });
});

describe("the quote carries the branch's COD answer", () => {
  it("parses an explicit switch + ceiling", () => {
    expect(parseCashOnDelivery({ enabled: false, maxOrderValuePaise: 25000 })).toEqual({
      enabled: false,
      maxOrderValuePaise: 25000,
    });
  });

  it("defaults a missing/odd block to DISABLED instead of inventing permission", () => {
    expect(parseCashOnDelivery(undefined)).toEqual(DEFAULT_CASH_ON_DELIVERY);
    // A non-boolean enabled is not permission; a malformed cap becomes 0
    // (deny-all) rather than the old unlimited default.
    expect(parseCashOnDelivery({ enabled: "yes", maxOrderValuePaise: "lots" })).toEqual({
      enabled: false,
      maxOrderValuePaise: 0,
    });
    expect(DEFAULT_CASH_ON_DELIVERY.enabled).toBe(false);
  });

  it("turns a malformed cap into deny-all, never an unlimited cash ceiling", () => {
    for (const badCap of [0, -5, 100.5, "lots"]) {
      const parsed = parseCashOnDelivery({ enabled: true, maxOrderValuePaise: badCap });
      expect(parsed.maxOrderValuePaise).toBe(0);
      const availability = cashOnDeliveryAvailability(
        ready({ enabled: true, maxOrderValuePaise: parsed.maxOrderValuePaise }, "takeaway"),
        1,
        "takeaway",
      );
      expect(availability.allowed, `cap ${String(badCap)}`).toBe(false);
    }
  });

  it("includes the answer on a non-delivery quote", () => {
    const parsed = parseCheckoutFees(
      { packagingFee: 15, cashOnDelivery: { enabled: true, maxOrderValuePaise: 30000 } },
      "takeaway",
    );
    expect(parsed).toMatchObject({
      serviceable: true,
      packagingFee: 15,
      cashOnDelivery: { enabled: true, maxOrderValuePaise: 30000 },
    });
  });

  it("includes the answer on a delivery quote", () => {
    const parsed = parseCheckoutFees(
      {
        serviceable: true,
        packagingFee: 15,
        deliveryFee: 40,
        deliveryQuoteId: "dfq_1",
        provider: "borzo",
        expiresAt: Date.now() + 60_000,
        cashOnDelivery: { enabled: false, maxOrderValuePaise: null },
      },
      "delivery",
    );
    expect(parsed).toMatchObject({
      serviceable: true,
      cashOnDelivery: { enabled: false, maxOrderValuePaise: null },
    });
  });
});
