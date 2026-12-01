/** @vitest-environment jsdom */
/**
 * Store binding at the canonical payment boundary.
 *
 * A gateway order is always minted against exactly one storefront — there is no
 * default outlet. These assertions used to live beside the legacy core Razorpay
 * wrapper (`src/core/integrations/razorpay/index.ts`), which had no production
 * importers and was deleted; the contract they pin now belongs to
 * `paymentsService.createOrder`, the single transport every checkout reaches
 * through PaymentRepository.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { paymentsService, type CreateOrderInput } from "./paymentsService";

type FetchCall = [string, RequestInit & { body?: string }];

const fetchMock = vi.fn(async (..._args: FetchCall) => ({
  ok: true,
  status: 200,
  statusText: "OK",
  text: async () =>
    JSON.stringify({
      razorpayOrderId: "order_gw_1",
      amountPaise: 43000,
      amount: 430,
      keyId: "rzp_test_placeholder",
      receipt: "rcpt_1",
    }),
  headers: { get: () => null },
}));

const lastBody = (): Record<string, unknown> => {
  const call = fetchMock.mock.calls.at(-1) as FetchCall;
  return JSON.parse(call[1].body as string);
};

beforeEach(() => {
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("paymentsService.createOrder — store binding", () => {
  it("types storeId as required — there is no default outlet", () => {
    // Compile-time guard: an optional `storeId` would widen this to
    // `string | undefined` and this declaration would stop compiling.
    const storeIdIsRequired: CreateOrderInput["storeId"] extends string ? true : never = true;
    expect(storeIdIsRequired).toBe(true);
  });

  it("fails closed when an untyped caller omits storeId", async () => {
    const untypedInput = {
      amount: 430,
      currency: "INR",
      receipt: "rcpt_1",
      fulfillment: "delivery",
    } as CreateOrderInput;

    const res = await paymentsService.createOrder(untypedInput);

    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error.code).toBe("MISSING_STORE");
    expect(res.error.retryable).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fails closed on a blank storeId instead of falling back to an outlet", async () => {
    const res = await paymentsService.createOrder({
      amount: 430,
      currency: "INR",
      receipt: "rcpt_1",
      fulfillment: "delivery",
      storeId: "   ",
    });

    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error.code).toBe("MISSING_STORE");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("forwards the caller's storeId to the gateway request", async () => {
    const res = await paymentsService.createOrder({
      amount: 430,
      currency: "INR",
      receipt: "rcpt_1",
      fulfillment: "delivery",
      storeId: "  str_surat_02  ",
    });

    // Trimmed, never dropped: the server prices and binds against this outlet.
    expect(lastBody().storeId).toBe("str_surat_02");
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data.orderId).toBe("order_gw_1");
    expect(res.data.amount).toBe(430);
  });
});
