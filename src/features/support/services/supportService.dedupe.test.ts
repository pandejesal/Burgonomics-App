/**
 * Double-submit guard for the support write routes: while an identical
 * create/reply is already in flight, a second caller (double-tap, Enter
 * repeat, double-invoke) joins the running request instead of posting a
 * duplicate. The entry releases on settle, so a deliberate retry after the
 * first attempt finished still goes through.
 *
 * The LOST-RESPONSE residual this header used to document (a retry issued
 * after a client timeout whose request had actually committed could still
 * duplicate server-side) is CLOSED by the idempotency key these writes now
 * send — see supportService.idempotency.test.ts for the key lifecycle and
 * functions/tests/tickets.idempotency.test.ts for the server convergence.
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

const TICKET_INPUT = {
  customerName: "Aarav Shah",
  branchId: "branch_1",
  category: "general_inquiry" as const,
  subject: "Where is my order?",
  description: "It has not arrived yet.",
};

const storedTicket = { id: "tkt_1", ticketNumber: "T-1", status: "open" };

const storedEvent = {
  id: "msg_1",
  actorName: "Aarav Shah",
  message: "Any update on my order?",
  timestamp: "2026-12-14T10:00:00.000Z",
};

function deferredResponse() {
  let resolveFetch: (value: unknown) => void = () => undefined;
  fetchMock.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveFetch = resolve;
      }),
  );
  // The service awaits auth/App Check headers before calling fetch, so the
  // test must wait until the request is actually in flight before resolving.
  return async (body: unknown) => {
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    resolveFetch({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => body,
    });
  };
}

describe("supportService double-submit dedupe", () => {
  it("runs one /tickets/create POST for concurrent identical creates, then releases", async () => {
    const resolve = deferredResponse();

    const first = supportService.submitTicketToLiveBackend(TICKET_INPUT);
    const second = supportService.submitTicketToLiveBackend({ ...TICKET_INPUT });
    await resolve(storedTicket);

    const [r1, r2] = await Promise.all([first, second]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(r1.success).toBe(true);
    expect(r2).toEqual(r1);

    // After settle the guard releases: a deliberate retry posts again.
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => storedTicket,
    });
    const third = await supportService.submitTicketToLiveBackend(TICKET_INPUT);
    expect(third.success).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not dedupe different creates", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => storedTicket,
    });
    const [r1, r2] = await Promise.all([
      supportService.submitTicketToLiveBackend(TICKET_INPUT),
      supportService.submitTicketToLiveBackend({
        ...TICKET_INPUT,
        subject: "A different question",
      }),
    ]);
    expect(r1.success).toBe(true);
    expect(r2.success).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("runs one /tickets/message POST for concurrent identical replies", async () => {
    const resolve = deferredResponse();
    const input = { ticketId: "tkt_1", text: "Any update on my order?" };

    const first = supportService.replyToTicket(input);
    const second = supportService.replyToTicket({ ...input });
    await resolve(storedEvent);

    const [r1, r2] = await Promise.all([first, second]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(r1.success).toBe(true);
    expect(r2).toEqual(r1);
  });
});

it("never shares an in-flight feedback between two accounts on one device", async () => {
  // Same terminal, quick account switch. The dedupe map used to be keyed by
  // content only, so B joined A's promise and saw success while B's feedback
  // was never written. The scope now includes the signed-in uid.
  fixture.currentUser = { uid: "uid_a", getIdToken: fixture.getIdToken } as never;
  let resolveA: (value: unknown) => void = () => undefined;
  fetchMock.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveA = resolve;
      }),
  );
  const first = supportService.submitFeedback({ rating: 5, comment: "great" });
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

  fixture.currentUser = { uid: "uid_b", getIdToken: fixture.getIdToken } as never;
  fetchMock.mockResolvedValueOnce({
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => ({ id: "fb_b" }),
  });
  const second = supportService.submitFeedback({ rating: 5, comment: "great" });

  resolveA({
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => ({ id: "fb_a" }),
  });
  const [a, b] = await Promise.all([first, second]);

  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(a.success).toBe(true);
  expect(b.success).toBe(true);
  expect((b as { data?: { id?: string } }).data?.id).toBe("fb_b");
});
