/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PaymentRepository } from "./repositories/PaymentRepository";
import { usePaymentStore } from "./state/paymentStore";

/**
 * F3 client verify after draft superseded (store.gatewayOrderId moved on while
 * a real Razorpay payment for an earlier gateway order completed):
 *  - PaymentRepository never stamps the NEW store internalOrderId onto the OLD
 *    gateway order's result;
 *  - server verify (with our intent-orderId resolution) returns `confirmedOrderId`
 *    as the INTERNAL order id, while `paymentsService` posted `orderId` = gateway
 *    id — PaymentRepository recovers that specific comparison mismatch so a
 *    REAL captured payment is reported `verified: true`;
 *  - explicit internal order claims, wrong payment ids and server errors still
 *    fail closed.
 */
const fetchMock = vi.fn();

const makeResponse = (status: number, body: unknown): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    statusText: "",
    text: async () => JSON.stringify(body),
    headers: { get: () => null },
  }) as unknown as Response;

describe("PaymentRepository.verifyPayment after draft superseded (F3)", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    localStorage.clear();
    usePaymentStore.setState({
      internalOrderId: null,
      gatewayOrderId: null,
      reconciliationPending: false,
      reconciliationReason: null,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("verifies a REAL captured payment for an older gateway order after store gatewayOrderId moved to a newer draft", async () => {
    // Store currently bound to a NEWER checkout/draft pair.
    usePaymentStore.getState().setInternalOrderId("ord_new_checkout");
    usePaymentStore.getState().setGatewayOrderId("order_rzp_new_checkout");

    fetchMock.mockImplementationOnce(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      // Never misbind the NEW checkout's internal order id to the OLD gateway order.
      expect(body.orderId).not.toBe("ord_new_checkout");
      expect(body.razorpayOrderId).toBe("order_rzp_old_paid");
      expect(body.orderId).toBe("order_rzp_old_paid"); // gateway id fallback in orderId slot
      // Fixed server resolved intent.orderId from verified razorpayOrderId binding:
      return makeResponse(200, {
        success: true,
        confirmedOrderId: "ord_old_paid",
        paymentId: "pay_old_paid",
      });
    });

    const repo = new PaymentRepository();
    const res = await repo.verifyPayment({
      orderId: "order_rzp_old_paid",
      paymentId: "pay_old_paid",
      signature: "sig_valid_old_payment",
      method: "upi",
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.data.verified).toBe(true);
      expect(res.data.confirmedOrderId).toBe("ord_old_paid");
    }
  });

  it("keeps normal store-bound verification attaching internalOrderId when gatewayOrderId matches", async () => {
    usePaymentStore.getState().setInternalOrderId("ord_bound_1");
    usePaymentStore.getState().setGatewayOrderId("order_rzp_bound_1");

    fetchMock.mockImplementationOnce(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      expect(body.orderId).toBe("ord_bound_1");
      expect(body.razorpayOrderId).toBe("order_rzp_bound_1");
      return makeResponse(200, {
        success: true,
        confirmedOrderId: "ord_bound_1",
        paymentId: "pay_bound_1",
      });
    });

    const repo = new PaymentRepository();
    const res = await repo.verifyPayment({
      orderId: "order_rzp_bound_1",
      paymentId: "pay_bound_1",
      signature: "sig_bound_1",
      method: "card",
    });
    expect(res.success && res.data.verified).toBe(true);
  });

  it("does NOT override an explicit internalOrderId claim when server confirmed a different order", async () => {
    usePaymentStore.getState().setInternalOrderId("ord_store_claim");
    usePaymentStore.getState().setGatewayOrderId("order_rzp_explicit");

    fetchMock.mockResolvedValueOnce(
      makeResponse(200, {
        success: true,
        confirmedOrderId: "ord_different_server",
        paymentId: "pay_exp",
      }),
    );
    const repo = new PaymentRepository();
    const res = await repo.verifyPayment({
      orderId: "order_rzp_explicit",
      paymentId: "pay_exp",
      signature: "sig_exp",
      method: "card",
      internalOrderId: "ord_explicit_caller",
    });
    expect(res.success).toBe(true);
    if (res.success) expect(res.data.verified).toBe(false);
  });

  it("does NOT mark verified when server responded success:false (or non-200 error like ORDER_MISMATCH)", async () => {
    usePaymentStore.getState().setGatewayOrderId("order_rzp_newer");
    fetchMock.mockResolvedValueOnce(
      makeResponse(409, { code: "ORDER_MISMATCH", error: "Payment belongs to a different order" }),
    );
    const repo = new PaymentRepository();
    const res = await repo.verifyPayment({
      orderId: "order_rzp_old_diff",
      paymentId: "pay_409",
      signature: "sig_409",
      method: "card",
    });
    expect(res.success).toBe(false);
    if (!res.success) expect(res.error.code).toBe("ORDER_MISMATCH");
  });

  it("does NOT mark verified when server echoed a DIFFERENT paymentId than the callback's payment id", async () => {
    usePaymentStore.getState().setGatewayOrderId("order_rzp_newer");
    fetchMock.mockResolvedValueOnce(
      makeResponse(200, {
        success: true,
        confirmedOrderId: "ord_internal_real",
        paymentId: "pay_SOMEONE_ELSE",
      }),
    );
    const repo = new PaymentRepository();
    const res = await repo.verifyPayment({
      orderId: "order_rzp_old_paymismatch",
      paymentId: "pay_expected",
      signature: "sig_pm",
      method: "card",
    });
    expect(res.success).toBe(true);
    if (res.success) expect(res.data.verified).toBe(false);
  });
});
