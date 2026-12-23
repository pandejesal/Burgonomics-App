/**
 * IDEMPOTENCY KEYS — client half of retry-safe support writes.
 *
 * The server derives a document id from sha256(uid + ":" + idempotencyKey), so
 * the client contract is: one key per submission INTENT, reused on every retry
 * of that intent, rotated only once the server CONFIRMS the write.
 *
 * These cases pin that lifecycle for all three customer writes (ticket create,
 * ticket reply, feedback) plus the key generator's server-accepted shape.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  getIdToken: vi.fn(async () => "id-token"),
  currentUser: null as { getIdToken: () => Promise<string> } | null,
}));

vi.mock("@/core/config/firebase", () => ({
  auth: {
    get currentUser() {
      return fixture.currentUser;
    },
  },
  getAppCheckToken: async () => "app-check-token",
}));

import {
  supportService,
  createSupportIdempotencyKey,
  resetSupportWriteIdempotencyKeys,
} from "./supportService";

const fetchMock = vi.fn();

beforeEach(() => {
  fixture.currentUser = { getIdToken: fixture.getIdToken };
  fixture.getIdToken.mockClear();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  resetSupportWriteIdempotencyKeys();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetSupportWriteIdempotencyKeys();
});

const TICKET_INPUT = {
  customerName: "Aarav Shah",
  branchId: "branch_1",
  category: "general_inquiry" as const,
  subject: "Where is my order?",
  description: "It has not arrived yet.",
};

function okResponse(body: unknown, status = 200) {
  return { ok: true, status, headers: { get: () => null }, json: async () => body };
}

function bodyOf(callIndex: number): Record<string, unknown> {
  const [, init] = fetchMock.mock.calls[callIndex] as [string, RequestInit];
  return JSON.parse(String(init.body)) as Record<string, unknown>;
}

describe("supportService idempotency keys", () => {
  it("reuses the SAME key for a retry of a failed ticket create, then rotates after success", async () => {
    fetchMock
      .mockResolvedValueOnce({ ok: false, status: 503 })
      .mockResolvedValueOnce(okResponse({ id: "tkt_1", ticketNumber: "T-1" }))
      .mockResolvedValueOnce(okResponse({ id: "tkt_2", ticketNumber: "T-2" }));

    const first = await supportService.submitTicketToLiveBackend(TICKET_INPUT);
    expect(first.success).toBe(false);

    // Retry of the SAME intent (a timeout/5xx may have committed): same key.
    const retry = await supportService.submitTicketToLiveBackend({ ...TICKET_INPUT });
    expect(retry.success).toBe(true);

    const firstKey = bodyOf(0).idempotencyKey;
    const retryKey = bodyOf(1).idempotencyKey;
    expect(typeof firstKey).toBe("string");
    expect(retryKey).toBe(firstKey);

    // Confirmed: the next submission is a NEW intent and gets a NEW key.
    const fresh = await supportService.submitTicketToLiveBackend({ ...TICKET_INPUT });
    expect(fresh.success).toBe(true);
    expect(bodyOf(2).idempotencyKey).not.toBe(firstKey);
  });

  it("uses a different key for a different ticket intent", async () => {
    fetchMock.mockResolvedValue(okResponse({ id: "tkt_1", ticketNumber: "T-1" }));

    await supportService.submitTicketToLiveBackend(TICKET_INPUT);
    await supportService.submitTicketToLiveBackend({
      ...TICKET_INPUT,
      subject: "A different question",
    });

    expect(bodyOf(0).idempotencyKey).not.toBe(bodyOf(1).idempotencyKey);
  });

  it("sends an explicitly supplied key verbatim", async () => {
    fetchMock.mockResolvedValue(okResponse({ id: "tkt_1", ticketNumber: "T-1" }));
    const explicit = "form-owned-draft-key-0001";

    await supportService.submitTicketToLiveBackend({ ...TICKET_INPUT, idempotencyKey: explicit });
    expect(bodyOf(0).idempotencyKey).toBe(explicit);
  });

  it("keeps the reply key across a transient failure and rotates it after success", async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 500 }).mockResolvedValueOnce(
      okResponse({
        id: "msg_1",
        message: "Any update?",
        actorName: "Aarav",
        timestamp: "2026-12-14T10:00:00.000Z",
      }),
    );

    const failed = await supportService.replyToTicket({ ticketId: "tkt_1", text: "Any update?" });
    expect(failed.success).toBe(false);
    const retried = await supportService.replyToTicket({ ticketId: "tkt_1", text: "Any update?" });
    expect(retried.success).toBe(true);

    expect(bodyOf(1).idempotencyKey).toBe(bodyOf(0).idempotencyKey);
  });

  it("keeps the feedback key across a transient failure and rotates it after success", async () => {
    fetchMock
      .mockResolvedValueOnce({ ok: false, status: 502 })
      .mockResolvedValueOnce(okResponse({ id: "fb_1" }, 201))
      .mockResolvedValueOnce(okResponse({ id: "fb_2" }, 201));

    const input = { rating: 4, comment: "nice" };
    const failed = await supportService.submitFeedback(input);
    expect(failed.success).toBe(false);
    const retried = await supportService.submitFeedback({ ...input });
    expect(retried.success).toBe(true);
    expect(bodyOf(1).idempotencyKey).toBe(bodyOf(0).idempotencyKey);

    const again = await supportService.submitFeedback({ ...input });
    expect(again.success).toBe(true);
    expect(bodyOf(2).idempotencyKey).not.toBe(bodyOf(0).idempotencyKey);
  });
});

describe("createSupportIdempotencyKey", () => {
  it("always produces a key the server schema accepts", () => {
    for (let i = 0; i < 20; i++) {
      const key = createSupportIdempotencyKey();
      expect(key.length).toBeGreaterThanOrEqual(8);
      expect(key.length).toBeLessThanOrEqual(128);
      // createTicketSchema/ticketMessageSchema/supportFeedbackSchema charset.
      expect(key).toMatch(/^[A-Za-z0-9._:-]+$/);
      expect(key).not.toMatch(/\s/);
    }
    // Distinct intents must not collide.
    expect(createSupportIdempotencyKey()).not.toBe(createSupportIdempotencyKey());
  });
});

it("reports a 409 draft conflict as a NON-retryable typed failure, never success", async () => {
  // The server refuses a reused key whose ticket content differs. Answering
  // it as success would pretend an edited draft was saved; marking it
  // retryable would let the UI repeat the same 409 forever.
  fetchMock.mockResolvedValueOnce({ ok: false, status: 409 });

  const res = await supportService.submitTicketToLiveBackend(TICKET_INPUT);
  expect(res.success).toBe(false);
  if (res.success) return;
  expect(res.error.code).toBe("TICKET_IDEMPOTENCY_CONFLICT");
  expect(res.error.retryable).toBe(false);
  expect(res.error.message).toContain("already exists");
});
