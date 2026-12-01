import { beforeEach, describe, expect, it, vi } from "vitest";
import { ok } from "@/core/network/http";
import type { PaymentOrder } from "@/features/payments/models";

// Transport is mocked: these tests pin the adapter's store-binding guard, not
// the HTTP path.
vi.mock("@/features/payments/services/paymentsService", () => ({
  paymentsService: { createOrder: vi.fn(), verify: vi.fn() },
}));

import { paymentsService } from "@/features/payments/services/paymentsService";
import { razorpayAdapter } from "./index";

type CreateOrderInput = Parameters<typeof razorpayAdapter.createOrder>[0];

const gatewayOrder: PaymentOrder = {
  orderId: "order_gw_1",
  keyId: "rzp_test_placeholder",
  amount: 43000,
  currency: "INR",
  receipt: "rcpt_1",
};

beforeEach(() => {
  vi.mocked(paymentsService.createOrder).mockReset();
  vi.mocked(paymentsService.createOrder).mockResolvedValue(ok(gatewayOrder));
});

describe("core razorpay adapter store binding", () => {
  it("types storeId as required — there is no default outlet", () => {
    // Compile-time guard: an optional `storeId` would widen this to
    // `string | undefined` and this declaration would stop compiling.
    const storeIdIsRequired: CreateOrderInput["storeId"] extends string ? true : never = true;
    expect(storeIdIsRequired).toBe(true);
  });

  it("fails closed when an untyped caller omits storeId", async () => {
    const untypedInput = { amount: 43000, receipt: "rcpt_1" } as CreateOrderInput;

    await expect(razorpayAdapter.createOrder(untypedInput)).rejects.toThrow(
      "razorpayAdapter.createOrder: storeId is required — refusing to create a gateway order without a real storefront.",
    );
    expect(paymentsService.createOrder).not.toHaveBeenCalled();
  });

  it("fails closed on a blank storeId instead of falling back to an outlet", async () => {
    await expect(
      razorpayAdapter.createOrder({ amount: 43000, receipt: "rcpt_1", storeId: "   " }),
    ).rejects.toThrow(/storeId is required/);
    expect(paymentsService.createOrder).not.toHaveBeenCalled();
  });

  it("forwards the caller's storeId to the payments transport", async () => {
    const result = await razorpayAdapter.createOrder({
      amount: 43000,
      receipt: "rcpt_1",
      storeId: "str_surat_02",
    });

    expect(paymentsService.createOrder).toHaveBeenCalledWith(
      expect.objectContaining({ storeId: "str_surat_02", currency: "INR", receipt: "rcpt_1" }),
    );
    expect(result).toEqual({
      orderId: "order_gw_1",
      amount: 43000,
      currency: "INR",
      receipt: "rcpt_1",
    });
  });
});
