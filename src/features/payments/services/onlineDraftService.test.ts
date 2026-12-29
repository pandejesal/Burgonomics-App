/** @vitest-environment jsdom */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ post: vi.fn() }));

vi.mock("@/core/network/httpClient", () => ({ httpClient: { post: h.post } }));
vi.mock("@/core/config/firebase", () => ({
  auth: { currentUser: { uid: "cust_draft_svc", getIdToken: async () => "id-token" } },
  getAppCheckToken: async () => null,
}));
vi.mock("@/core/config/functionsBase", () => ({
  defaultFunctionsBase: () => "https://functions.test",
}));

import { createOnlineDraftOnServer, retireOnlineDraftOnServer } from "./onlineDraftService";

const httpError = (status: number, code: string, message = "refused") =>
  Object.assign(new Error(message), { response: { status, data: { code, error: message } } });

describe("onlineDraftService refusal mapping (F1)", () => {
  beforeEach(() => {
    h.post.mockReset();
  });

  it("retireOnlineDraftOnServer returns ok only on matching server-confirmed retirement receipt", async () => {
    h.post.mockResolvedValueOnce({ data: { retired: true, orderId: "ord_1", attemptId: "att_1" } });
    expect(await retireOnlineDraftOnServer("ord_1", "att_1")).toEqual({
      success: true,
      data: undefined,
    });

    h.post.mockResolvedValueOnce({
      data: { retired: true, orderId: "ord_other", attemptId: "att_1" },
    });
    const mismatch = await retireOnlineDraftOnServer("ord_1", "att_1");
    expect(mismatch.success).toBe(false);
    if (!mismatch.success) expect(mismatch.error.code).toBe("DRAFT_RETIRE_UNCONFIRMED");
  });

  it("maps server DRAFT_PAYMENT_IN_PROGRESS with fail-closed in-progress copy", async () => {
    h.post.mockRejectedValueOnce(httpError(409, "DRAFT_PAYMENT_IN_PROGRESS"));
    const res = await retireOnlineDraftOnServer("ord_1", "att_1");
    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.error.code).toBe("DRAFT_PAYMENT_IN_PROGRESS");
      expect(res.error.message).toMatch(/previous online payment/i);
    }
  });

  it.each(["ORDER_DRAFT_INVALID", "DRAFT_NOT_OPEN"])(
    "preserves server refusal code %s so caller can verify non-paid state before local clear",
    async (code) => {
      h.post.mockRejectedValueOnce(httpError(409, code, "Draft closed or invalid"));
      const res = await retireOnlineDraftOnServer("ord_1", "att_1");
      expect(res.success).toBe(false);
      if (!res.success) expect(res.error.code).toBe(code);
    },
  );

  it("keeps network/transport errors as unconfirmed and retryable DRAFT_RETIRE_UNCONFIRMED", async () => {
    h.post.mockRejectedValueOnce(new Error("Network Error"));
    const res = await retireOnlineDraftOnServer("ord_1", "att_1");
    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.error.code).toBe("DRAFT_RETIRE_UNCONFIRMED");
      expect(res.error.retryable).toBe(true);
    }
  });

  it("createOnlineDraftOnServer maps ORDER_DRAFT_INVALID and DRAFT_NOT_OPEN non-retryable and NOT blind draftRefused", async () => {
    for (const code of ["ORDER_DRAFT_INVALID", "DRAFT_NOT_OPEN"]) {
      h.post.mockRejectedValueOnce(httpError(409, code, "Order closed"));
      const res = await createOnlineDraftOnServer({
        orderId: "ord_1",
        attemptId: "att_1",
        storeId: "s1",
        orderType: "takeaway",
        items: [{ productId: "p1", quantity: 1 }],
      });
      expect(res.success).toBe(false);
      if (!res.success) {
        expect(res.error.code).toBe(code);
        expect(res.error.retryable).toBe(false);
        expect(res.error.details?.draftRefused).not.toBe(true);
      }
    }
  });
});
