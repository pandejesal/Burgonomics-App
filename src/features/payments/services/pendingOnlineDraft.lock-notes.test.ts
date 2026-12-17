/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/features/auth/utils/scopedPersistence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/auth/utils/scopedPersistence")>()),
  currentScopedUid: () => "uid_online_test",
}));

import type { OnlineDraftRequest } from "./onlineDraftService";
import {
  OnlineDraftLockUnavailableError,
  claimPendingOnlineDraft,
  minimalOnlineDraftRequest,
  onlineDraftNotesDigest,
  readPendingOnlineDraft,
  sameOnlineDraftContext,
} from "./pendingOnlineDraft";

const request = (overrides: Partial<OnlineDraftRequest> = {}): OnlineDraftRequest => ({
  orderId: "ord_1",
  attemptId: "attempt_1",
  storeId: "store_1",
  orderType: "takeaway",
  items: [{ productId: "p1", quantity: 1, notes: "less spicy" }],
  notes: "ring the bell",
  fulfillmentInstructions: "leave at gate 2",
  ...overrides,
});

function stubLocks(requestImpl: (cb: () => unknown) => Promise<unknown>) {
  Object.defineProperty(window.navigator, "locks", {
    configurable: true,
    value: { request: (_key: string, cb: () => unknown) => requestImpl(cb) },
  });
}

beforeEach(() => localStorage.clear());
afterEach(() => {
  Reflect.deleteProperty(window.navigator, "locks");
  vi.restoreAllMocks();
});

describe("claimPendingOnlineDraft lock handling", () => {
  it("fails closed with a typed retry error when Web Locks are unavailable", async () => {
    Reflect.deleteProperty(window.navigator, "locks");
    const err = await claimPendingOnlineDraft("uid_online_test", "attempt_1", request()).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(OnlineDraftLockUnavailableError);
    expect((err as OnlineDraftLockUnavailableError).code).toBe("ONLINE_DRAFT_LOCK_UNAVAILABLE");
    expect((err as Error).message).toMatch(/retry/i);
    expect(readPendingOnlineDraft()).toBeNull();
    expect(localStorage.length).toBe(0);
  });

  it("fails closed when the lock request rejects before the callback runs", async () => {
    stubLocks(async () => {
      throw new DOMException("denied", "NotAllowedError");
    });
    await expect(
      claimPendingOnlineDraft("uid_online_test", "attempt_1", request()),
    ).rejects.toBeInstanceOf(OnlineDraftLockUnavailableError);
    expect(localStorage.length).toBe(0);
  });

  it("propagates a claim failure raised under the lock, not a lock error", async () => {
    stubLocks(async (cb) => cb());
    await expect(claimPendingOnlineDraft("uid_other", "attempt_1", request())).rejects.toThrowError(
      /account changed/i,
    );
  });

  it("claims under a granted lock and persists only a notes digest", async () => {
    stubLocks(async (cb) => cb());
    const saved = await claimPendingOnlineDraft("uid_online_test", "attempt_1", request());
    expect(saved.attemptId).toBe("attempt_1");
    expect(saved.request.notesDigest).toBe(onlineDraftNotesDigest(request()));
    const raw = Array.from({ length: localStorage.length }, (_, i) =>
      localStorage.getItem(localStorage.key(i) ?? ""),
    ).join("\n");
    expect(raw).not.toContain("ring the bell");
    expect(raw).not.toContain("leave at gate 2");
    expect(raw).not.toContain("less spicy");
    expect(readPendingOnlineDraft()?.orderId).toBe("ord_1");
  });
});

describe("notes digest in draft context", () => {
  it("changes when order notes, fulfilment instructions, or item notes change", () => {
    const base = minimalOnlineDraftRequest(request());
    expect(sameOnlineDraftContext(base, minimalOnlineDraftRequest(request()))).toBe(true);
    expect(
      sameOnlineDraftContext(base, minimalOnlineDraftRequest(request({ notes: "do not ring" }))),
    ).toBe(false);
    expect(
      sameOnlineDraftContext(
        base,
        minimalOnlineDraftRequest(request({ fulfillmentInstructions: "hand to guard" })),
      ),
    ).toBe(false);
    expect(
      sameOnlineDraftContext(
        base,
        minimalOnlineDraftRequest(
          request({ items: [{ productId: "p1", quantity: 1, notes: "extra spicy" }] }),
        ),
      ),
    ).toBe(false);
  });

  it("still matches when only order/attempt ids differ", () => {
    const a = minimalOnlineDraftRequest(request());
    const b = minimalOnlineDraftRequest(request({ orderId: "ord_2", attemptId: "attempt_2" }));
    expect(sameOnlineDraftContext(a, b)).toBe(true);
  });

  it("never claims a legacy digest-less record matches a fresh request", () => {
    const legacy = minimalOnlineDraftRequest(
      request({
        notes: undefined,
        fulfillmentInstructions: undefined,
        items: [{ productId: "p1", quantity: 1 }],
      }),
    );
    delete legacy.notesDigest;
    const fresh = minimalOnlineDraftRequest(request());
    expect(sameOnlineDraftContext(legacy, fresh)).toBe(false);
    expect(sameOnlineDraftContext(legacy, { ...legacy })).toBe(true);
  });
});
