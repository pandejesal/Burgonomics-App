/** @vitest-environment jsdom */
/**
 * Drop-pin binding for ready delivery quotes:
 *  - quoteCheckoutFees records ctx.dropLat/dropLng on the ready state;
 *  - deliveryQuoteView disables PAY when the current context drop pin differs
 *    from the ready quote's recorded pin (pre-binding pin-less quotes follow
 *    the same storeId/branchId precedent);
 *  - tiny GPS jitter (<= 0.0001 deg) does NOT discard a valid quote;
 *  - non-delivery quotes are not bound to a drop pin.
 */
import { describe, expect, it } from "vitest";
import { deliveryQuoteView } from "@/features/checkout/utils/deliveryQuoteView";
import { quoteCheckoutFees } from "@/features/checkout/services/checkoutQuote";
import {
  buildCheckoutFeesContext,
  type CheckoutFeesState,
} from "@/features/checkout/state/checkoutFeesTypes";

const NOW = 1_700_000_000_000;

const deliveryReady = (overrides: Record<string, unknown> = {}): CheckoutFeesState =>
  ({
    status: "ready",
    orderType: "delivery",
    packagingFee: 15,
    deliveryFee: 57,
    deliveryQuoteId: "q_del",
    provider: "borzo",
    expiresAt: NOW + 60_000,
    storeId: "store_a",
    branchId: "branch_a",
    dropLat: 19.076,
    dropLng: 72.8777,
    ...overrides,
  }) as CheckoutFeesState;

describe("quoteCheckoutFees records the drop pin on ready quotes", () => {
  it("stamps ctx.dropLat/dropLng onto a serviceable ready quote", async () => {
    const ctx = buildCheckoutFeesContext({
      storeId: "store_a",
      branchId: "branch_a",
      orderType: "delivery",
      dropLat: 19.0761234,
      dropLng: 72.8777123,
      cartSubtotalPaise: 25000,
    });

    const state = await quoteCheckoutFees(ctx, {
      request: async () =>
        ({
          success: true,
          data: {
            serviceable: true,
            packagingFee: 15,
            deliveryFee: 57,
            freeDeliveryApplied: false,
            freeDeliveryThresholdPaise: null,
            deliverySubsidyPaise: 0,
            deliveryQuoteId: "q_pin_1",
            provider: "borzo",
            expiresAt: Date.now() + 60_000,
            cashOnDelivery: { enabled: false, maxOrderValuePaise: null },
          },
        }) as never,
    });

    expect(state.status).toBe("ready");
    if (state.status === "ready") {
      expect(state.dropLat).toBe(19.076123);
      expect(state.dropLng).toBe(72.877712);
    }
  });
});

describe("deliveryQuoteView drop-pin binding", () => {
  it("refuses PAY when input drop pin differs from the ready quote's pin", () => {
    const view = deliveryQuoteView({
      state: deliveryReady(),
      fulfillment: "delivery",
      hasAddress: true,
      storeId: "store_a",
      branchId: "branch_a",
      dropLat: 19.09,
      dropLng: 72.88,
      now: NOW,
    });

    expect(view.payEnabled).toBe(false);
    expect(view.status).toBe("loading");
    expect(view.deliveryQuoteId).toBeNull();
  });

  it("enables PAY when context drop pin matches the quote pin", () => {
    const view = deliveryQuoteView({
      state: deliveryReady({ dropLat: 19.076, dropLng: 72.8777 }),
      fulfillment: "delivery",
      hasAddress: true,
      storeId: "store_a",
      dropLat: 19.076,
      dropLng: 72.8777,
      now: NOW,
    });

    expect(view.payEnabled).toBe(true);
    expect(view.deliveryQuoteId).toBe("q_del");
  });

  it("leaves a pre-binding quote without a recorded pin usable (matches storeId precedent)", () => {
    const view = deliveryQuoteView({
      state: deliveryReady({ dropLat: undefined, dropLng: undefined }),
      fulfillment: "delivery",
      hasAddress: true,
      dropLat: 19.076,
      dropLng: 72.8777,
      now: NOW,
    });

    expect(view.payEnabled).toBe(true);
  });

  it("tolerates tiny GPS jitter (<= 0.0001 deg) without discarding the quote", () => {
    const view = deliveryQuoteView({
      state: deliveryReady({ dropLat: 19.076, dropLng: 72.8777 }),
      fulfillment: "delivery",
      hasAddress: true,
      dropLat: 19.07605,
      dropLng: 72.87778,
      now: NOW,
    });

    expect(view.payEnabled).toBe(true);
  });

  it("does not bind a takeaway quote to a drop pin", () => {
    const view = deliveryQuoteView({
      state: {
        status: "ready",
        orderType: "takeaway",
        packagingFee: 10,
        deliveryFee: 0,
        deliveryQuoteId: null,
        provider: null,
        expiresAt: null,
        storeId: "store_a",
        dropLat: 19.076,
        dropLng: 72.8777,
      },
      fulfillment: "takeaway",
      hasAddress: false,
      storeId: "store_a",
      now: NOW,
    });

    expect(view.payEnabled).toBe(true);
    expect(view.packagingFee).toBe(10);
  });
});
