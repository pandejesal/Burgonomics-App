/** @vitest-environment jsdom */
/**
 * W16-R1 F01: the delivery-handover code family (plaintext, hash, attempts,
 * lock deadline) is a server-side secret. `orderFromFirestore` spread the raw
 * order document into the Order and the persisted orders cache wrote it
 * verbatim, so a legacy doc carrying `deliveryOtp` (top-level, nested in
 * `payment` or `meta`) leaked it into localStorage.
 *
 * The REAL repository read/store path is exercised here; only Firestore and
 * HTTP are faked. `deliveryOtpConsumedAt` / `deliveryOtpVersion` are customer-
 * visible lifecycle facts and must survive.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  uid: "uid_secrets_1" as string | null,
  getDoc: vi.fn(),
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
}));

vi.mock("@/core/network/httpClient", () => ({
  httpClient: { post: vi.fn(), get: vi.fn() },
}));

import { OrderRepository } from "./OrderRepository";
import { useOrdersStore } from "@/features/orders/state/ordersStore";
import { configureAuthUidSource, scopedStorageKey } from "@/features/auth/utils/scopedPersistence";

const SECRET_VALUES = [
  "4826",
  "sha256:hash-top",
  "hash-in-payment",
  "hash-in-meta",
  "31337",
  "987654321",
];

function rawOrder(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const now = new Date().toISOString();
  return {
    shortCode: "BG-SECRET",
    fulfillment: "delivery",
    store: { id: "outlet_1", name: "Outlet", address: "", area: "", city: "", phone: "" },
    items: [],
    totals: { grandTotal: 100, subtotal: 100, taxes: 0, packingFee: 0, deliveryFee: 0 },
    placedAt: now,
    updatedAt: now,
    userId: fixture.uid,
    customerId: fixture.uid,
    status: { code: "PREPARING", label: "Preparing", kind: "in_progress", terminal: false },
    payment: { method: "cash", label: "Cash", status: "pending" },
    ...overrides,
  };
}

function docFor(raw: Record<string, unknown>) {
  fixture.getDoc.mockResolvedValue({ exists: () => true, id: "ord_secret", data: () => raw });
}

function persistedJson(uid: string): string {
  const raw = window.localStorage.getItem(scopedStorageKey("burg.orders", uid));
  expect(raw, "persisted orders cache").toBeTruthy();
  return raw as string;
}

function keysIn(value: unknown, keys = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const entry of value) keysIn(entry, keys);
    return keys;
  }
  if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      keys.add(key);
      keysIn(child, keys);
    }
  }
  return keys;
}

function expectNoSecrets(uid: string) {
  const json = persistedJson(uid);
  for (const secret of SECRET_VALUES) expect(json).not.toContain(secret);
  const parsed = JSON.parse(json) as unknown;
  const keys = keysIn(parsed);
  for (const key of [
    "deliveryOtp",
    "deliveryOtpHash",
    "deliveryOtpAttempts",
    "deliveryOtpLockedUntil",
  ]) {
    expect(keys.has(key), key).toBe(false);
  }
}

function useUid(uid: string) {
  fixture.uid = uid;
  configureAuthUidSource({ getUid: () => uid, subscribe: () => () => {} });
}

beforeEach(() => {
  vi.clearAllMocks();
  useOrdersStore.getState().clearAll();
  window.localStorage.clear();
});

describe("delivery handover secrets never reach the persisted orders cache", () => {
  it("getOrder strips the OTP family from a raw doc but keeps consumed-at/version", async () => {
    useUid("uid_secrets_1");
    docFor(
      rawOrder({
        deliveryOtp: "4826",
        deliveryOtpHash: "sha256:hash-top",
        deliveryOtpAttempts: 31337,
        deliveryOtpLockedUntil: 987654321,
        deliveryOtpConsumedAt: "2026-12-01T10:00:00.000Z",
        deliveryOtpVersion: 2,
        payment: {
          method: "cash",
          label: "Cash",
          status: "pending",
          deliveryOtp: "4826",
          deliveryOtpHash: "hash-in-payment",
        },
        meta: { deliveryOtp: "4826", deliveryOtpHash: "hash-in-meta", kotNumber: "KOT-1" },
      }),
    );

    const res = await new OrderRepository().getOrder("ord_secret");

    expect(res.success).toBe(true);
    if (!res.success) return;
    const order = res.data as unknown as Record<string, unknown>;
    expect(order.deliveryOtp).toBeUndefined();
    expect(order.deliveryOtpConsumedAt).toBe("2026-12-01T10:00:00.000Z");
    expect(order.deliveryOtpVersion).toBe(2);
    expect((order.meta as Record<string, unknown>).kotNumber).toBe("KOT-1");
    expectNoSecrets("uid_secrets_1");
  });

  it("finalizePaidOrder persists no OTP family from the server document", async () => {
    useUid("uid_secrets_2");
    docFor(
      rawOrder({
        userId: "uid_secrets_2",
        customerId: "uid_secrets_2",
        status: { code: "CONFIRMED", label: "Confirmed", kind: "upcoming", terminal: false },
        paymentStatus: "completed",
        payment: {
          method: "online",
          label: "UPI",
          status: "completed",
          razorpayPaymentId: "pay_secret_1",
          deliveryOtp: "4826",
          deliveryOtpHash: "hash-in-payment",
        },
        meta: { deliveryOtpHash: "hash-in-meta" },
        deliveryOtp: "4826",
        deliveryOtpHash: "sha256:hash-top",
      }),
    );

    const res = await new OrderRepository().finalizePaidOrder({
      confirmedOrderId: "ord_secret",
      transactionId: "pay_secret_1",
    });

    expect(res.success).toBe(true);
    expectNoSecrets("uid_secrets_2");
  });

  it("markPaymentFailed persists no OTP family when it rehydrates from the server doc", async () => {
    useUid("uid_secrets_3");
    docFor(
      rawOrder({
        userId: "uid_secrets_3",
        customerId: "uid_secrets_3",
        status: "PLACED",
        paymentStatus: "failed",
        payment: { method: "online", label: "UPI", status: "failed", deliveryOtp: "4826" },
        meta: { deliveryOtpHash: "hash-in-meta" },
        deliveryOtp: "4826",
        deliveryOtpHash: "sha256:hash-top",
      }),
    );

    const res = await new OrderRepository().markPaymentFailed("ord_secret");

    expect(res.success).toBe(true);
    expectNoSecrets("uid_secrets_3");
  });
});
