import { beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  getOrder: vi.fn(),
  getOrderFresh: vi.fn(),
  recheckPaymentStatus: vi.fn(),
}));

vi.mock("@/features/orders", () => ({
  orderRepository: {
    getOrder: fixture.getOrder,
    getOrderFresh: fixture.getOrderFresh,
  },
}));

vi.mock("@/features/payments/services/paymentsService", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/features/payments/services/paymentsService")>();
  return {
    ...actual,
    paymentsService: {
      ...actual.paymentsService,
      recheckPaymentStatus: fixture.recheckPaymentStatus,
    },
  };
});

import { recheckDraftPayment } from "./recheckDraftPayment";

const pendingOrder = {
  id: "ord_internal_1",
  status: { code: "PLACED", kind: "upcoming", terminal: false },
  payment: { status: "pending" },
  reconciliation: null,
};

const failedOrder = {
  id: "ord_internal_1",
  status: { code: "PLACED", kind: "upcoming", terminal: false },
  payment: { status: "failed" },
  reconciliation: null,
};

describe("recheckDraftPayment — shared server payment recheck", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fixture.getOrderFresh.mockResolvedValue({ success: true, data: pendingOrder });
    fixture.getOrder.mockResolvedValue({ success: true, data: pendingOrder });
  });

  it("releases without HTTP recheck when the first strict Firestore read already proves uncaptured", async () => {
    fixture.getOrderFresh.mockResolvedValueOnce({ success: true, data: failedOrder });

    const result = await recheckDraftPayment({ internalOrderId: "ord_internal_1" });

    expect(result.kind).toBe("uncaptured");
    expect(fixture.getOrderFresh).toHaveBeenCalledTimes(1);
    expect(fixture.getOrder).not.toHaveBeenCalled();
    expect(fixture.recheckPaymentStatus).not.toHaveBeenCalled();
  });

  it("uncaptured HTTP outcome releases ONLY after a second strict read shows Firestore payment.status failed", async () => {
    fixture.getOrderFresh
      .mockResolvedValueOnce({ success: true, data: pendingOrder })
      .mockResolvedValueOnce({ success: true, data: failedOrder });
    fixture.recheckPaymentStatus.mockResolvedValueOnce({
      success: true,
      data: { outcome: "uncaptured", orderId: "ord_internal_1" },
    });

    const result = await recheckDraftPayment({ internalOrderId: "ord_internal_1" });

    expect(result).toMatchObject({
      kind: "uncaptured",
      source: "gateway-recheck",
      orderId: "ord_internal_1",
    });
    expect(fixture.recheckPaymentStatus).toHaveBeenCalledWith({ orderId: "ord_internal_1" });
    expect(fixture.getOrderFresh).toHaveBeenCalledTimes(2);
  });

  it("KEEPS the guard when HTTP says uncaptured but fresh Firestore still shows pending", async () => {
    fixture.getOrderFresh.mockResolvedValue({ success: true, data: pendingOrder });
    fixture.recheckPaymentStatus.mockResolvedValue({
      success: true,
      data: { outcome: "uncaptured", orderId: "ord_internal_1" },
    });

    const result = await recheckDraftPayment({ internalOrderId: "ord_internal_1" });

    expect(result.kind).toBe("pending");
    expect(fixture.getOrderFresh).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["pending outcome", { success: true, data: { outcome: "pending", orderId: "ord_internal_1" } }],
    [
      "HTTP failure ApiResult",
      { success: false, error: { code: "GATEWAY_UNAVAILABLE", message: "down", retryable: true } },
    ],
  ])("KEEPS the guard on %s without a second Firestore read", async (_label, httpResult) => {
    fixture.recheckPaymentStatus.mockResolvedValueOnce(httpResult);

    const result = await recheckDraftPayment({ internalOrderId: "ord_internal_1" });

    expect(result.kind).toBe("pending");
    expect(fixture.getOrderFresh).toHaveBeenCalledTimes(1);
  });

  it("KEEPS the guard when the recheck HTTP call rejects or times out", async () => {
    fixture.recheckPaymentStatus.mockRejectedValueOnce(new Error("network down"));
    expect((await recheckDraftPayment({ internalOrderId: "ord_internal_1" })).kind).toBe("pending");

    fixture.recheckPaymentStatus.mockImplementationOnce(() => new Promise(() => {}));
    expect(
      (await recheckDraftPayment({ internalOrderId: "ord_internal_1", timeoutMs: 20 })).kind,
    ).toBe("pending");
  });

  it("refreshes strictly and returns paid on outcome 'paid' (caller still finalizes server-side)", async () => {
    fixture.getOrderFresh.mockResolvedValue({ success: true, data: pendingOrder });
    fixture.recheckPaymentStatus.mockResolvedValueOnce({
      success: true,
      data: { outcome: "paid", orderId: "ord_internal_1" },
    });

    const result = await recheckDraftPayment({ internalOrderId: "ord_internal_1" });

    expect(result).toEqual({ kind: "paid", orderId: "ord_internal_1", order: pendingOrder });
    expect(fixture.getOrderFresh).toHaveBeenCalledTimes(2);
  });

  it("NEVER passes a Razorpay gateway id or blank id to the recheck endpoint", async () => {
    for (const bad of ["order_ABCDEFGHIJKLMN", "", "   ", null, undefined]) {
      expect((await recheckDraftPayment({ internalOrderId: bad })).kind).toBe("pending");
    }
    expect(fixture.getOrderFresh).not.toHaveBeenCalled();
    expect(fixture.recheckPaymentStatus).not.toHaveBeenCalled();
  });

  it("aborts with non-actionable pending when shouldContinue turns false mid-flight", async () => {
    let current = true;
    fixture.getOrderFresh.mockImplementationOnce(async () => {
      current = false;
      return { success: true, data: failedOrder };
    });

    const result = await recheckDraftPayment({
      internalOrderId: "ord_internal_1",
      shouldContinue: () => current,
    });

    expect(result.kind).toBe("pending");
    expect(fixture.recheckPaymentStatus).not.toHaveBeenCalled();
  });
});
