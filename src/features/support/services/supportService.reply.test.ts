/**
 * Customer in-thread replies hit the REAL route: POST /tickets/message
 * (functions/src/index.ts, requireAuthWithStaffRegistryScope +
 * ticketMessageSchema). The body carries only the message text:
 *  - identity is bound server-side from the verified token,
 *  - no `visibility` field is ever sent (absent = customer-visible, so the
 *    server stores it on the customer timeline and pushes staff).
 *
 * Failures are honest: status-only copy, never the server body (it may echo
 * the message text), and an empty draft never reaches the network.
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

import { supportService } from "./supportService";

const fetchMock = vi.fn();

beforeEach(() => {
  fixture.currentUser = { getIdToken: fixture.getIdToken };
  fixture.getIdToken.mockClear();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const storedEvent = {
  id: "msg_1",
  action: "message_added",
  actorId: "uid_a",
  actorName: "Aarav Shah",
  actorRole: "customer",
  message: "Any update on my order?",
  visibility: "customer",
  timestamp: "2026-12-14T10:00:00.000Z",
};

describe("supportService.replyToTicket", () => {
  it("posts only ticketId + text to /tickets/message with auth and App Check headers", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => storedEvent,
    });

    const res = await supportService.replyToTicket({
      ticketId: " tkt_1 ",
      text: "  Any update on my order?  ",
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://localhost:5001/test-project/us-central1/api/tickets/message");
    expect(init.method).toBe("POST");
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    // Retry key (idempotency) rides along: the server derives the stored
    // message id from it, so a retry after a lost response does not append a
    // duplicate reply. Everything else stays exactly ticketId + text.
    expect(body).toMatchObject({ ticketId: "tkt_1", text: "Any update on my order?" });
    expect(typeof body.idempotencyKey).toBe("string");
    expect(String(body.idempotencyKey).length).toBeGreaterThanOrEqual(8);
    expect(Object.keys(body).sort()).toEqual(["idempotencyKey", "text", "ticketId"]);
    expect("visibility" in body).toBe(false);
    expect("senderId" in body).toBe(false);
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer id-token");
    expect((init.headers as Record<string, string>)["X-Firebase-AppCheck"]).toBe("app-check-token");
    expect(res).toEqual({
      success: true,
      data: {
        id: "msg_1",
        authorName: "Aarav Shah",
        authorRole: "customer",
        text: "Any update on my order?",
        at: "2026-12-14T10:00:00.000Z",
      },
    });
  });

  it("reports a status-only retryable failure and never echoes the server body", async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 503,
      text: async () => "internal detail: ticket tkt_1 text secret",
    });

    const res = await supportService.replyToTicket({ ticketId: "tkt_1", text: "hello" });

    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error.code).toBe("TICKET_MESSAGE_FAILED");
    expect(res.error.message).toContain("HTTP 503");
    expect(res.error.message).not.toContain("secret");
    expect(res.error.retryable).toBe(true);
  });

  it("does not retry a client refusal (4xx is not marked retryable)", async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 403 });

    const res = await supportService.replyToTicket({ ticketId: "tkt_1", text: "hello" });

    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error.retryable).toBe(false);
  });

  it("never posts an empty reply", async () => {
    const res = await supportService.replyToTicket({ ticketId: "tkt_1", text: "   " });

    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error.code).toBe("TICKET_MESSAGE_EMPTY");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("turns a thrown network error into a retryable failure", async () => {
    fetchMock.mockRejectedValue(new Error("network down"));

    const res = await supportService.replyToTicket({ ticketId: "tkt_1", text: "hello" });

    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error.code).toBe("TICKET_MESSAGE_FAILED");
    expect(res.error.retryable).toBe(true);
  });

  it("a 2xx WITHOUT a stored message id is unconfirmed, never a fabricated success", async () => {
    // A captive portal / intercepting proxy / backend regression can answer 200
    // with an empty body. The old code fabricated `msg_local_*`, cleared the draft
    // and forgot the retry key: the reply vanished on refresh, and a re-typed
    // retry duplicated a message that HAD committed.
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({}) });

    const res = await supportService.replyToTicket({ ticketId: "tkt_1", text: "hello" });

    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error.code).toBe("TICKET_MESSAGE_UNCONFIRMED");
    expect(res.error.retryable).toBe(true);
    expect(JSON.stringify(res)).not.toContain("msg_local_");
  });

  it("keeps the retry key after an unconfirmed 2xx so the replay is the SAME intent", async () => {
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({}) });
    const first = await supportService.replyToTicket({ ticketId: "tkt_1", text: "hello" });
    expect(first.success).toBe(false);
    const firstKey = JSON.parse(String(fetchMock.mock.calls[0][1].body)).idempotencyKey;
    expect(typeof firstKey).toBe("string");

    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ ...storedEvent, id: "msg_2" }),
    });
    const second = await supportService.replyToTicket({ ticketId: "tkt_1", text: "hello" });
    expect(second.success).toBe(true);
    const secondKey = JSON.parse(String(fetchMock.mock.calls[1][1].body)).idempotencyKey;
    // Same intent = same key, so a message that committed is found by the server
    // instead of appended twice.
    expect(secondKey).toBe(firstKey);
  });

  it("an unparseable (HTML) 2xx is unconfirmed too", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError("unexpected token <");
      },
    });
    const res = await supportService.replyToTicket({ ticketId: "tkt_1", text: "hello" });
    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error.code).toBe("TICKET_MESSAGE_UNCONFIRMED");
  });
});
