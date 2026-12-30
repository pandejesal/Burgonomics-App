import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * setWhatsappOptIn — server-first transport proof.
 *
 * Before this, the service merge-wrote `{ whatsappOptIn, updatedAt }` straight
 * to Firestore, omitting the server `whatsappOptInAt` stamp the sender consent
 * gate requires. These cases pin:
 *  - POST to `${defaultFunctionsBase()}/orders/whatsappOptIn` via httpClient
 *    (authSetup attaches bearer + App Check on httpClient);
 *  - ZERO client Firestore writes (no setDoc/updateDoc fallback, ever);
 *  - honest failure ApiResult on server/network refusal or bad body, leaving
 *    the prior toggle value untouched so callers never toast false success.
 */

const fixture = vi.hoisted(() => ({
  uid: "uid_wa_owner_1" as string | null,
  getDoc: vi.fn(),
  setDoc: vi.fn(),
  updateDoc: vi.fn(),
  post: vi.fn(),
  warn: vi.fn(),
}));

vi.mock("@/core/config/firebase", () => ({
  auth: {
    get currentUser() {
      return fixture.uid ? { uid: fixture.uid } : null;
    },
    authStateReady: () => Promise.resolve(),
  },
  db: { kind: "db" },
}));

vi.mock("firebase/firestore", () => ({
  doc: (_db: unknown, path: string, id: string) => ({ path: `${path}/${id}`, id }),
  getDoc: (ref: unknown) => fixture.getDoc(ref),
  getDocFromServer: (ref: unknown) => fixture.getDoc(ref),
  setDoc: (...args: unknown[]) => fixture.setDoc(...args),
  updateDoc: (...args: unknown[]) => fixture.updateDoc(...args),
}));

vi.mock("@/core/network/httpClient", () => ({
  httpClient: { post: (...args: unknown[]) => fixture.post(...args) },
}));

vi.mock("@/core/config/functionsBase", () => ({
  defaultFunctionsBase: () => "https://functions.example.test/api",
}));

vi.mock("@/core/logging/logger", () => ({
  logger: {
    warn: (...args: unknown[]) => fixture.warn(...args),
    info: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

import { ordersService } from "./ordersService";

const BASE = "https://functions.example.test/api";

function rawOrder(uid: string, orderId: string, whatsappOptIn = false) {
  return {
    id: orderId,
    shortCode: "BG-WA1",
    fulfillment: "delivery",
    store: { id: "outlet_1", name: "Outlet", address: "", area: "", city: "", phone: "" },
    items: [],
    totals: { grandTotal: 100, subtotal: 100, taxes: 0, packingFee: 0, deliveryFee: 0 },
    placedAt: new Date().toISOString(),
    userId: uid,
    customerId: uid,
    whatsappOptIn,
    status: "CONFIRMED",
    payment: { method: "cash", label: "Cash", status: "pending" },
  };
}

function seedFirestoreOrder(uid: string, orderId: string, whatsappOptIn = false) {
  fixture.getDoc.mockResolvedValue({
    exists: () => true,
    id: orderId,
    data: () => rawOrder(uid, orderId, whatsappOptIn),
  });
}

let seq = 0;

beforeEach(() => {
  vi.clearAllMocks();
  seq += 1;
  fixture.uid = `uid_wa_owner_${seq}`;
  seedFirestoreOrder(fixture.uid, `ord_wa_${seq}`, false);
  fixture.post.mockResolvedValue({
    status: 200,
    data: { success: true, orderId: `ord_wa_${seq}`, whatsappOptIn: true },
  });
});

describe("ordersService.setWhatsappOptIn — server route", () => {
  it("POSTs { orderId, optIn } to /orders/whatsappOptIn and NEVER writes Firestore directly", async () => {
    const orderId = `ord_wa_${seq}`;
    fixture.post.mockResolvedValue({
      status: 200,
      data: { success: true, orderId, whatsappOptIn: true },
    });

    const res = await ordersService.setWhatsappOptIn(orderId, true);
    expect(res.success).toBe(true);
    if (res.success) expect(res.data.whatsappOptIn).toBe(true);

    expect(fixture.post).toHaveBeenCalledTimes(1);
    expect(fixture.post.mock.calls[0][0]).toBe(`${BASE}/orders/whatsappOptIn`);
    expect(fixture.post.mock.calls[0][1]).toEqual({ orderId, optIn: true });
    expect(fixture.setDoc).not.toHaveBeenCalled();
    expect(fixture.updateDoc).not.toHaveBeenCalled();
  });

  it("supports opt-out and the { success, optIn } response variant", async () => {
    const orderId = `ord_wa_${seq}`;
    fixture.post.mockResolvedValueOnce({
      status: 200,
      data: { success: true, optIn: false },
    });
    const off = await ordersService.setWhatsappOptIn(orderId, false);
    expect(off.success).toBe(true);
    if (off.success) expect(off.data.whatsappOptIn).toBe(false);
    expect(fixture.post.mock.calls[0][1]).toEqual({ orderId, optIn: false });

    fixture.post.mockResolvedValueOnce({
      status: 200,
      data: { success: true, optIn: true },
    });
    const on = await ordersService.setWhatsappOptIn(orderId, true);
    expect(on.success).toBe(true);
    if (on.success) expect(on.data.whatsappOptIn).toBe(true);
    expect(fixture.setDoc).not.toHaveBeenCalled();
  });

  it("on server/network failure returns fail and NEVER falls back to a client write or false cache opt-in", async () => {
    const orderId = `ord_wa_${seq}`;
    fixture.post.mockRejectedValue(
      Object.assign(new Error("HTTP 500"), {
        status: 500,
        response: {
          data: { code: "WHATSAPP_OPT_IN_FAILED", error: "Failed to update WhatsApp preference" },
        },
      }),
    );

    const res = await ordersService.setWhatsappOptIn(orderId, true);
    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.error.code).toBe("WHATSAPP_OPT_IN_FAILED");
      expect(res.error.retryable).toBe(true);
    }
    expect(fixture.setDoc).not.toHaveBeenCalled();
    expect(fixture.updateDoc).not.toHaveBeenCalled();

    // Prior toggle value remains false in the cached order.
    const read = await ordersService.getOrder(orderId);
    expect(read.success && read.data?.whatsappOptIn).toBe(false);
  });

  it("maps 403 refusal without retryable flag and without changing cached preference", async () => {
    const orderId = `ord_wa_${seq}`;
    fixture.post.mockRejectedValue(
      Object.assign(new Error("HTTP 403"), {
        status: 403,
        response: { data: { code: "ORDER_NOT_OWNED", error: "Forbidden" } },
      }),
    );
    const res = await ordersService.setWhatsappOptIn(orderId, true);
    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.error.code).toBe("ORDER_NOT_OWNED");
      expect(res.error.retryable).toBe(false);
    }
    expect(fixture.setDoc).not.toHaveBeenCalled();
  });

  it("refuses a malformed or contradictory 200 body instead of reporting success", async () => {
    const orderId = `ord_wa_${seq}`;
    fixture.post.mockResolvedValue({ status: 200, data: { success: false, whatsappOptIn: true } });
    expect((await ordersService.setWhatsappOptIn(orderId, true)).success).toBe(false);

    fixture.post.mockResolvedValue({ status: 200, data: { success: true, whatsappOptIn: false } });
    expect((await ordersService.setWhatsappOptIn(orderId, true)).success).toBe(false);

    expect(fixture.setDoc).not.toHaveBeenCalled();
  });

  it("rejects empty id or non-boolean optIn before any network call", async () => {
    expect((await ordersService.setWhatsappOptIn("", true)).success).toBe(false);
    expect(
      (await ordersService.setWhatsappOptIn("ord_x", "true" as unknown as boolean)).success,
    ).toBe(false);
    expect(fixture.post).not.toHaveBeenCalled();
  });

  it("discards the result when the account changes mid-flight (R03)", async () => {
    const orderId = `ord_wa_${seq}`;
    fixture.post.mockImplementation(async () => {
      fixture.uid = "uid_wa_different_account";
      return { status: 200, data: { success: true, orderId, whatsappOptIn: true } };
    });
    const res = await ordersService.setWhatsappOptIn(orderId, true);
    expect(res.success).toBe(false);
    if (!res.success) expect(res.error.code).toBe("AUTH_CHANGED");
  });
});
