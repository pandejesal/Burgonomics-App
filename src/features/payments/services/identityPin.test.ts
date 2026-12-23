/**
 * IDENTITY PIN on checkout POSTs.
 *
 * The request body is built for the account the repository pinned, but the
 * Authorization header is whatever the LIVE Firebase SDK user is. Another tab's
 * sign-in switches `auth.currentUser` while the app store still shows the old
 * account (the identity fence compares the STORE uid), so without this check
 * A's basket could be written as B's order - an unpaid order with A's items in
 * B's history, and A's durable draft poisoned.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ uid: "uid_a" as string | null }));

vi.mock("@/core/config/firebase", () => ({
  auth: {
    get currentUser() {
      return state.uid ? { uid: state.uid, getIdToken: async () => "id-token" } : null;
    },
  },
  getAppCheckToken: async () => "app-check-token",
}));

import { createCashOrderOnServer } from "./cashOrderService";
import { createOnlineDraftOnServer } from "./onlineDraftService";

const cashRequest = { items: [{ id: "i1", qty: 1 }] } as never;
const onlineRequest = { items: [{ id: "i1", qty: 1 }], attemptId: "att_1" } as never;

beforeEach(() => {
  state.uid = "uid_a";
});

describe("cash order identity pin", () => {
  it("refuses before the POST when the live SDK user switched accounts", async () => {
    const post = vi.fn();
    state.uid = "uid_b";
    const switched = await createCashOrderOnServer(cashRequest, {
      transport: { post } as never,
      expectedUid: "uid_a",
    });
    expect(switched.success).toBe(false);
    if (switched.success) return;
    expect(switched.error.code).toBe("IDENTITY_MISMATCH");
    expect(switched.error.retryable).toBe(true);
    expect(post).not.toHaveBeenCalled();
  });

  it("posts when the live SDK user is the pinned account", async () => {
    const post = vi.fn(async () => ({
      data: { orderId: "ord_1", cashDuePaise: 100, totals: {}, status: { code: "PLACED" } },
    }));
    const res = await createCashOrderOnServer(cashRequest, {
      transport: { post } as never,
      expectedUid: "uid_a",
    });
    expect(post).toHaveBeenCalledTimes(1);
    expect(res.success).toBe(true);
  });

  it("does not refuse merely because the SDK has no live user yet", async () => {
    // No currentUser means buildHeaders sends NO token: the server answers 401.
    // It is not a cross-account write, and refusing here broke every checkout
    // harness (and any pre-token-refresh race) for no security gain.
    const post = vi.fn(async () => ({
      data: { orderId: "ord_1", cashDuePaise: 100, totals: {}, status: { code: "PLACED" } },
    }));
    state.uid = null;
    const res = await createCashOrderOnServer(cashRequest, {
      transport: { post } as never,
      expectedUid: "uid_a",
    });
    expect(post).toHaveBeenCalledTimes(1);
    expect(res.success).toBe(true);
  });
});

describe("online draft identity pin", () => {
  it("refuses before the POST when the live SDK user switched accounts", async () => {
    const post = vi.fn();
    state.uid = "uid_b";
    const res = await createOnlineDraftOnServer(onlineRequest, {
      transport: { post } as never,
      expectedUid: "uid_a",
    });
    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error.code).toBe("IDENTITY_MISMATCH");
    expect(res.error.retryable).toBe(true);
    expect(post).not.toHaveBeenCalled();
  });

  it("posts when the live SDK user is the pinned account", async () => {
    const post = vi.fn(async () => ({ data: { orderId: "ord_1", amountPaise: 100 } }));
    const res = await createOnlineDraftOnServer(onlineRequest, {
      transport: { post } as never,
      expectedUid: "uid_a",
    });
    expect(post).toHaveBeenCalledTimes(1);
    expect(res.success).toBe(true);
  });
});
