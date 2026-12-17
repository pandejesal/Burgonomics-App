/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { paymentsService } from "./paymentsService";
import type { ApiResult } from "@/core/network/http";
import type { PaymentStatus } from "@/features/payments/models";
import { usePaymentStore } from "@/features/payments/state/paymentStore";

// A08 A2 / P1-14 regression: the create-order transport used to collapse every
// failure into the LOCAL `GATEWAY_ERROR` code, so the server's structured
// money-time refusals (409 ITEM_UNAVAILABLE / ITEM_PRICE_UNVERIFIED) could
// never reach the customer-facing curated lists in checkout/payment. Same
// policy as the verify path: structured codes stay put and are non-retryable;
// only transport/provider failures stay retryable.

const fetchMock = vi.fn();

const makeResponse = (status: number, body: unknown): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    statusText: "",
    text: async () => JSON.stringify(body),
    // backendPost only reads Retry-After on 202; keep the accessor present.
    headers: { get: () => null },
  }) as unknown as Response;

const VALID_INPUT = {
  amount: 199,
  currency: "INR" as const,
  receipt: "rcpt_trx_1",
  storeId: "store_1",
  fulfillment: "takeaway",
  orderType: "takeaway" as const,
  orderId: "ord_internal_1",
};

describe("paymentsService.createOrder - structured server refusals survive transport", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("surfaces the server's 409 ITEM_UNAVAILABLE verbatim and non-retryable", async () => {
    fetchMock.mockResolvedValueOnce(
      makeResponse(409, {
        error: "Biryani is no longer available — please review your cart.",
        code: "ITEM_UNAVAILABLE",
      }),
    );
    const res = await paymentsService.createOrder(VALID_INPUT);
    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.error.code).toBe("ITEM_UNAVAILABLE");
      expect(res.error.message).toContain("no longer available");
      expect(res.error.retryable).toBe(false);
    }
  });

  it("surfaces 409 ITEM_PRICE_UNVERIFIED the same way (fail-closed on unverifiable price)", async () => {
    fetchMock.mockResolvedValueOnce(
      makeResponse(409, {
        error:
          "An item could not be verified against the menu — please refresh your cart and try again.",
        code: "ITEM_PRICE_UNVERIFIED",
      }),
    );
    const res = await paymentsService.createOrder(VALID_INPUT);
    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.error.code).toBe("ITEM_PRICE_UNVERIFIED");
      expect(res.error.retryable).toBe(false);
    }
  });

  it("keeps network failures as retryable GATEWAY_ERROR", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("failed to fetch"));
    const res = await paymentsService.createOrder(VALID_INPUT);
    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.error.code).toBe("GATEWAY_ERROR");
      expect(res.error.retryable).toBe(true);
    }
  });

  it("maps a bare 503 (no code) to retryable GATEWAY_ERROR", async () => {
    fetchMock.mockResolvedValueOnce(makeResponse(503, { error: " momentarily unavailable" }));
    const res = await paymentsService.createOrder(VALID_INPUT);
    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.error.code).toBe("GATEWAY_ERROR");
      expect(res.error.retryable).toBe(true);
    }
  });

  it("surfaces a 409 STORE_NOT_LINKED verbatim, non-retryable, for either envelope shape", async () => {
    // Flat envelope (code beside the message).
    fetchMock.mockResolvedValueOnce(
      makeResponse(409, {
        code: "STORE_NOT_LINKED",
        error: "This outlet isn't taking online orders yet.",
      }),
    );
    const flat = await paymentsService.createOrder(VALID_INPUT);
    expect(flat.success).toBe(false);
    if (!flat.success) {
      expect(flat.error.code).toBe("STORE_NOT_LINKED");
      expect(flat.error.message).toContain("isn't taking online orders");
      expect(flat.error.retryable).toBe(false);
    }

    // Nested envelope (the transport must not lose `error.code` and collapse
    // the refusal into a retryable GATEWAY_ERROR).
    fetchMock.mockResolvedValueOnce(
      makeResponse(409, {
        success: false,
        error: {
          code: "STORE_NOT_LINKED",
          message: "This outlet isn't taking online orders yet.",
        },
      }),
    );
    const nested = await paymentsService.createOrder(VALID_INPUT);
    expect(nested.success).toBe(false);
    if (!nested.success) {
      expect(nested.error.code).toBe("STORE_NOT_LINKED");
      expect(nested.error.message).toContain("isn't taking online orders");
      expect(nested.error.retryable).toBe(false);
    }
  });

  it("still parses a successful gateway order (create contract unchanged)", async () => {
    fetchMock.mockResolvedValueOnce(
      makeResponse(200, { razorpayOrderId: "order_rzp_ok", amountPaise: 19900, keyId: "rzp_test" }),
    );
    const res = await paymentsService.createOrder(VALID_INPUT);
    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.data.razorpayOrderId).toBe("order_rzp_ok");
      expect(res.data.amountPaise).toBe(19900);
      expect(res.data.amount).toBe(199);
    }
  });

  it("carries the server pricing breakdown (incl. discount) onto the normalized order", async () => {
    fetchMock.mockResolvedValueOnce(
      makeResponse(200, {
        razorpayOrderId: "order_rzp_discounted",
        amountPaise: 19900,
        keyId: "rzp_test",
        pricing: {
          foodSubtotal: 250,
          packagingFee: 15,
          deliveryFee: 0,
          discount: 66,
          loyaltyDiscount: 0,
          grandTotal: 199,
          pricingDegraded: false,
          split: { totalAmountPaise: 19900, brandCommissionPaise: "bad" },
        },
      }),
    );
    const res = await paymentsService.createOrder(VALID_INPUT);
    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.data.pricing?.discount).toBe(66);
      expect(res.data.pricing?.grandTotal).toBe(199);
      // Malformed split values are dropped, never carried as money.
      expect(res.data.pricing?.split).toEqual({ totalAmountPaise: 19900 });
    }
  });

  it("drops a malformed pricing.discount instead of carrying it as a marker", async () => {
    fetchMock.mockResolvedValueOnce(
      makeResponse(200, {
        razorpayOrderId: "order_rzp_bad_pricing",
        amountPaise: 19900,
        keyId: "rzp_test",
        pricing: { discount: "66", grandTotal: 199 },
      }),
    );
    const res = await paymentsService.createOrder(VALID_INPUT);
    expect(res.success).toBe(true);
    if (res.success) expect(res.data.pricing?.discount).toBeUndefined();
  });

  it("fails closed when a 200 payment-order response has no payable amount", async () => {
    fetchMock.mockResolvedValueOnce(
      makeResponse(200, { razorpayOrderId: "order_rzp_no_amount", keyId: "rzp_test" }),
    );
    const res = await paymentsService.createOrder(VALID_INPUT);
    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.error.code).toBe("GATEWAY_ERROR");
      expect(res.error.message).toContain("no payable amount");
      expect(res.error.retryable).toBe(true);
    }
  });

  it("fails closed when a 200 payment-order response says zero paise", async () => {
    fetchMock.mockResolvedValueOnce(
      makeResponse(200, { razorpayOrderId: "order_rzp_zero", amountPaise: 0, keyId: "rzp_test" }),
    );
    const res = await paymentsService.createOrder(VALID_INPUT);
    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.error.code).toBe("GATEWAY_ERROR");
      expect(res.error.message).toContain("no payable amount");
    }
  });
});

/**
 * A 202 TRANSFER_IN_PROGRESS retry used to fire again with ZERO delay when the
 * server sent no Retry-After, hammering the split transfer. The retry must wait
 * a bounded non-zero fallback instead.
 */
describe("paymentsService.verify - TRANSFER_IN_PROGRESS fallback backoff", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    usePaymentStore.getState().reset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    usePaymentStore.getState().reset();
  });

  it("waits 500ms before retrying when Retry-After is absent", async () => {
    vi.useFakeTimers();
    fetchMock
      .mockResolvedValueOnce(makeResponse(202, { code: "TRANSFER_IN_PROGRESS" }))
      .mockResolvedValueOnce(
        makeResponse(200, {
          success: true,
          confirmedOrderId: "ord_internal_1",
          paymentId: "pay_trx_1",
        }),
      );
    usePaymentStore.getState().setInternalOrderId("ord_internal_1");
    usePaymentStore.getState().setGatewayOrderId("order_rzp_1");

    let settled = false;
    const request = paymentsService
      .verify({
        orderId: "order_rzp_1",
        paymentId: "pay_trx_1",
        signature: "sig_trx_1",
        method: "online",
      })
      .finally(() => {
        settled = true;
      });
    void request.catch(() => undefined);

    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);

    // No immediate retry: the fallback backoff is still running at 499ms.
    await vi.advanceTimersByTimeAsync(499);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const res = await request;
    expect(res.success).toBe(true);
  });
});

/**
 * F1 (payment honesty): the payments API exposes ONLY
 * /createPaymentOrder, /verifyPayment, /refund and /webhook. There is no
 * cancellation route and no status read. The transport used to answer these
 * two calls with a fabricated success after a bare `delay()` — `cancel` said
 * "cancelled" and `getStatus` said "waiting" without a single request, so the
 * screen could report a gateway cancellation the backend never performed.
 *
 * An unsupported operation must fail closed and say so, with no invented
 * endpoint, no placeholder success and no busy-wait pretending work happened.
 */
describe("paymentsService.cancel / getStatus — no server contract, no fake success", () => {
  const syntheticGatewayOrderId = "order_synth_cancel_1";

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    usePaymentStore.getState().reset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    usePaymentStore.getState().reset();
  });

  it("cancel reports PAYMENT_CANCEL_UNSUPPORTED and never claims the gateway cancelled", async () => {
    // Fake timers keep "no fabricated wait" deterministic without leaving a
    // dangling promise: any placeholder delay is flushed below, so the promise
    // always settles and the assertion reports the honest result.
    vi.useFakeTimers();
    try {
      const before = usePaymentStore.getState();
      const timersBefore = vi.getTimerCount();
      const request = paymentsService.cancel(syntheticGatewayOrderId);
      // Never leave a rejection unobserved if an assertion below throws first.
      void request.catch(() => undefined);
      const scheduledWhilePending = vi.getTimerCount() - timersBefore;

      await vi.advanceTimersByTimeAsync(150);
      const res: ApiResult<null> = await request;

      // No pretend success: the backend has no cancellation contract.
      expect(res.success).toBe(false);
      if (!res.success) {
        expect(res.error.code).toBe("PAYMENT_CANCEL_UNSUPPORTED");
        expect(res.error.retryable).toBe(false);
        // Bounded, customer-safe copy — never a fabricated "cancelled" claim.
        expect(res.error.message.length).toBeGreaterThan(0);
      }

      // Nothing was sent: no guessed endpoint, no placeholder transport call.
      expect(fetchMock).not.toHaveBeenCalled();
      // No busy-wait pretending work is happening (pre-fix: delay(100)).
      expect(scheduledWhilePending).toBe(0);
      // No payment/order state was mutated by a "cancellation".
      const after = usePaymentStore.getState();
      expect(after.status).toBe(before.status);
      expect(after.order).toBe(before.order);
      expect(after.internalOrderId).toBe(before.internalOrderId);
      expect(after.gatewayOrderId).toBe(before.gatewayOrderId);
      expect(after.failure).toBe(before.failure);
    } finally {
      vi.useRealTimers();
    }
  });

  it("getStatus reports PAYMENT_STATUS_UNAVAILABLE instead of a fabricated waiting/success", async () => {
    vi.useFakeTimers();
    try {
      const timersBefore = vi.getTimerCount();
      const request = paymentsService.getStatus(syntheticGatewayOrderId);
      void request.catch(() => undefined);
      const scheduledWhilePending = vi.getTimerCount() - timersBefore;

      await vi.advanceTimersByTimeAsync(150);
      const res: ApiResult<PaymentStatus> = await request;

      expect(res.success).toBe(false);
      if (!res.success) {
        expect(res.error.code).toBe("PAYMENT_STATUS_UNAVAILABLE");
        expect(res.error.retryable).toBe(false);
        expect(res.error.message.length).toBeGreaterThan(0);
      }

      expect(fetchMock).not.toHaveBeenCalled();
      // Pre-fix: `getStatus()` awaited delay(100) and answered "waiting".
      expect(scheduledWhilePending).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("paymentsService.createOrder - stalled response body times out", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("aborts when the server stalls mid-body instead of hanging on res.text()", async () => {
    vi.useFakeTimers();
    let textCalls = 0;
    fetchMock.mockImplementationOnce(
      (_url: unknown, init?: RequestInit) =>
        Promise.resolve({
          ok: true,
          status: 200,
          statusText: "OK",
          headers: { get: () => null },
          // Headers arrive instantly; the BODY never does. The timeout must
          // stay armed across res.text() (pre-fix it was cleared on headers
          // and this await hung the payment forever).
          text: () => {
            textCalls += 1;
            return new Promise<string>((_resolve, reject) => {
              init?.signal?.addEventListener(
                "abort",
                () => {
                  const err = new Error("The operation was aborted");
                  err.name = "AbortError";
                  reject(err);
                },
                { once: true },
              );
            });
          },
        } as unknown as Response),
    );

    const promise = paymentsService.createOrder(VALID_INPUT);
    void promise.catch(() => undefined);
    //Let the request reach the body read, then blow past any configured timeout.
    await vi.advanceTimersByTimeAsync(0);
    expect(textCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(60_000);

    const res = await promise;
    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.error.code).toBe("GATEWAY_ERROR");
      expect(res.error.retryable).toBe(true);
      expect(res.error.message).toContain("timed out");
    }
  });

  it("still succeeds when the body resolves inside the timeout", async () => {
    fetchMock.mockResolvedValueOnce(
      makeResponse(200, {
        razorpayOrderId: "order_abc123",
        amountPaise: 19900,
        keyId: "rzp_test_key",
      }),
    );
    const res = await paymentsService.createOrder(VALID_INPUT);
    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.data.orderId).toBe("order_abc123");
    }
  });
});
