/**
 * P1 privacy/data-loss fences in useCustomerTickets.refresh:
 * - a previous account's in-flight read (or its failure) must never
 *   overwrite/persist over the new account's list after an account switch;
 * - a superseded refresh for the same account is discarded (generation);
 * - a ticket created locally while a refresh is in flight survives that
 *   refresh landing with a snapshot that predates the creation;
 * - rows the server no longer returns (and that predate the read) are
 *   still dropped — the server list stays the source of truth.
 *
 * @vitest-environment jsdom
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fail, ok, type ApiResult } from "@/core/network/http";
import type { TicketMessage, TicketReadRow } from "@/features/support/services/ticketReads";
import type { CustomerTicket } from "./useCustomerTickets";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({
  user: null as { id: string; phone: string; name?: string } | null,
  listTickets: vi.fn(),
  submitTicket: vi.fn(),
  uploadEvidence: vi.fn(),
  replyToTicket: vi.fn(),
}));

vi.mock("@/features/support/services/supportService", () => ({
  supportService: {
    listTickets: fixture.listTickets,
    submitTicketToLiveBackend: fixture.submitTicket,
    uploadEvidence: fixture.uploadEvidence,
    replyToTicket: fixture.replyToTicket,
  },
}));

vi.mock("@/features/stores/services/outletConfigService", () => ({
  outletConfigService: { resolveBranchId: vi.fn(async () => "branch_1") },
}));

vi.mock("@/features/stores/state/storeStore", () => {
  const useStoreSelection = Object.assign(
    (selector: (state: { activeStore: { id: string } }) => unknown) =>
      selector({ activeStore: { id: "store_1" } }),
    { getState: () => ({ activeStore: { id: "store_1" } }) },
  );
  return { useStoreSelection };
});

vi.mock("@/features/auth/state/authStore", () => {
  const useAuthStore = Object.assign(
    (selector: (state: { user: { id: string; phone: string; name?: string } | null }) => unknown) =>
      selector({ user: fixture.user }),
    { getState: () => ({ user: fixture.user }) },
  );
  return { useAuthStore };
});

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { ticketsKeyFor, useCustomerTickets } from "./useCustomerTickets";

type HookResult = ReturnType<typeof useCustomerTickets>;
type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const reads: Deferred<ApiResult<TicketReadRow[]>>[] = [];

const row = (id: string): TicketReadRow => ({
  id,
  ticketNumber: `TKT-${id.toUpperCase()}`,
  subject: "Help needed",
  description: "Please help with this order",
  status: "OPEN",
  category: "late_delivery",
  priority: "normal",
  attachments: [],
  createdAt: new Date(Date.now() - 60_000).toISOString(),
});

let hookResult: HookResult | undefined;
function Probe() {
  hookResult = useCustomerTickets();
  return <output>{hookResult.tickets.map((t) => t.id).join(",")}</output>;
}
const ids = () => hookResult?.tickets.map((t) => t.id) ?? [];

let container: HTMLDivElement;
let root: Root;

async function mount() {
  await act(async () => root.render(<Probe />));
}
async function rerender() {
  await act(async () => root.render(<Probe />));
}

beforeEach(() => {
  localStorage.clear();
  fixture.user = { id: "uid_a", phone: "+919800000000", name: "A" };
  reads.length = 0;
  hookResult = undefined;
  fixture.listTickets.mockReset();
  fixture.listTickets.mockImplementation(() => {
    const d = deferred<ApiResult<TicketReadRow[]>>();
    reads.push(d);
    return d.promise;
  });
  fixture.submitTicket.mockReset();
  fixture.uploadEvidence.mockReset();
  fixture.replyToTicket.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  localStorage.clear();
});

describe("useCustomerTickets refresh fences", () => {
  it("discards a previous account's in-flight read after an account switch", async () => {
    await mount();
    expect(reads).toHaveLength(1); // uid_a read in flight

    fixture.user = { id: "uid_b", phone: "+919811111111", name: "B" };
    await rerender();
    expect(reads).toHaveLength(2); // uid_b read started

    await act(async () => reads[1].resolve(ok([row("b1")])));
    expect(ids()).toEqual(["b1"]);

    // Previous account's read lands late: no state overwrite, no persist.
    await act(async () => reads[0].resolve(ok([row("a1")])));
    expect(ids()).toEqual(["b1"]);
    expect(hookResult?.listError).toBeNull();

    const storedB = localStorage.getItem(ticketsKeyFor("uid_b")) ?? "";
    expect(storedB).toContain('"b1"');
    expect(storedB).not.toContain('"a1"');
    const storedA = localStorage.getItem(ticketsKeyFor("uid_a")) ?? "";
    expect(storedA).not.toContain('"a1"');
  });

  it("discards a previous account's read failure after an account switch", async () => {
    await mount();
    fixture.user = { id: "uid_b", phone: "+919811111111", name: "B" };
    await rerender();

    await act(async () => reads[1].resolve(ok([row("b1")])));
    await act(async () => reads[0].reject(new Error("boom")));

    expect(ids()).toEqual(["b1"]);
    expect(hookResult?.listError).toBeNull();
  });

  it("discards a superseded refresh for the same account (generation guard)", async () => {
    await mount();
    await act(async () => reads[0].resolve(ok([])));
    expect(ids()).toEqual([]);

    await act(async () => {
      void hookResult?.refresh();
    });
    await act(async () => {
      void hookResult?.refresh();
    });
    expect(reads).toHaveLength(3);

    await act(async () => reads[2].resolve(ok([row("x1")])));
    expect(ids()).toEqual(["x1"]);

    await act(async () => reads[1].resolve(ok([row("y1")])));
    expect(ids()).toEqual(["x1"]);
  });

  it("keeps a just-created ticket when an earlier-started refresh lands without it", async () => {
    await mount();
    expect(reads).toHaveLength(1); // refresh in flight before creation

    fixture.submitTicket.mockResolvedValue(
      ok({ id: "new1", ticketNumber: "TKT-NEW1", createdAt: Date.now() }),
    );
    let created: { success: boolean } | undefined;
    await act(async () => {
      created = await hookResult?.createTicket({
        category: "OTHER",
        description: "My order never arrived at all",
        branchId: "branch_1",
      });
    });
    expect(created?.success).toBe(true);
    expect(ids()).toEqual(["new1"]);

    // The in-flight refresh's snapshot predates the creation.
    await act(async () => reads[0].resolve(ok([])));
    expect(ids()).toEqual(["new1"]);
    expect(localStorage.getItem(ticketsKeyFor("uid_a")) ?? "").toContain('"new1"');
  });

  it("shows and persists only the new account's cache after a switch", async () => {
    const ticket = (id: string): CustomerTicket => ({
      id,
      ticketNumber: `TKT-${id.toUpperCase()}`,
      category: "OTHER",
      categoryLabel: "General Query or Feedback",
      description: `Cached ${id}`,
      photos: [],
      status: "OPEN",
      priority: "normal",
      escalationLevel: 1,
      createdAt: new Date(Date.now() - 60_000).toISOString(),
      slaMinutes: null,
    });
    localStorage.setItem(ticketsKeyFor("uid_a"), JSON.stringify([ticket("a_cached")]));
    localStorage.setItem(ticketsKeyFor("uid_b"), JSON.stringify([ticket("b_cached")]));

    const renders: Array<{ ids: string[]; loading: boolean; error: string | null }> = [];
    function SwitchProbe() {
      const value = useCustomerTickets();
      hookResult = value;
      renders.push({
        ids: value.tickets.map((t) => t.id),
        loading: value.isLoading,
        error: value.listError,
      });
      return null;
    }

    await act(async () => root.render(<SwitchProbe />));
    expect(ids()).toEqual(["a_cached"]);
    // Give account A a listError and resolve its read.
    await act(async () => reads[0].reject(new Error("boom")));
    expect(hookResult?.listError).not.toBeNull();
    expect(hookResult?.isLoading).toBe(false);

    renders.length = 0;
    fixture.user = { id: "uid_b", phone: "+919811111111", name: "B" };
    await act(async () => {
      root.render(<SwitchProbe />);
    });

    // First render after the identity switch must already be empty/clean:
    // no one-frame flash of A's tickets, error or loading flag.
    expect(renders[0]).toEqual({ ids: [], loading: false, error: null });
    for (const frame of renders) {
      expect(frame.ids).not.toContain("a_cached");
      expect(frame.error).toBeNull();
    }
    expect(ids()).toEqual(["b_cached"]);
  });

  it("drops a stale cached row the server no longer returns", async () => {
    const stale: CustomerTicket = {
      id: "old1",
      ticketNumber: "TKT-OLD1",
      category: "OTHER",
      categoryLabel: "General Query or Feedback",
      description: "Old cached ticket text",
      photos: [],
      status: "OPEN",
      priority: "normal",
      escalationLevel: 1,
      createdAt: new Date(Date.now() - 86_400_000).toISOString(),
      slaMinutes: null,
    };
    localStorage.setItem(ticketsKeyFor("uid_a"), JSON.stringify([stale]));

    await mount();
    expect(ids()).toEqual(["old1"]); // cache shown while loading

    await act(async () => reads[0].resolve(ok([])));
    expect(ids()).toEqual([]);
  });
});

const storedReply: TicketMessage = {
  id: "msg_1",
  authorName: "You",
  authorRole: "customer",
  text: "Need an update please",
  at: "2026-12-14T10:00:00.000Z",
};

describe("useCustomerTickets in-thread reply", () => {
  it("appends the stored reply to the ticket thread and persists it", async () => {
    await mount();
    await act(async () => reads[0].resolve(ok([row("t1")])));
    fixture.replyToTicket.mockResolvedValue(ok(storedReply));

    let result: ApiResult<TicketMessage> | undefined;
    await act(async () => {
      result = await hookResult?.replyToTicket("t1", "Need an update please");
    });

    expect(result?.success).toBe(true);
    expect(fixture.replyToTicket).toHaveBeenCalledWith({
      ticketId: "t1",
      text: "Need an update please",
    });
    expect(hookResult?.tickets[0].messages).toEqual([storedReply]);
    expect(localStorage.getItem(ticketsKeyFor("uid_a")) ?? "").toContain("Need an update please");
  });

  it("shares one in-flight request for a double submit", async () => {
    await mount();
    await act(async () => reads[0].resolve(ok([row("t1")])));
    const pending = deferred<ApiResult<TicketMessage>>();
    fixture.replyToTicket.mockReturnValue(pending.promise);

    let first: Promise<ApiResult<TicketMessage>> | undefined;
    let second: Promise<ApiResult<TicketMessage>> | undefined;
    await act(async () => {
      first = hookResult?.replyToTicket("t1", "hello");
      second = hookResult?.replyToTicket("t1", "hello");
    });

    expect(fixture.replyToTicket).toHaveBeenCalledTimes(1);

    await act(async () => pending.resolve(ok(storedReply)));
    expect((await first!)?.success).toBe(true);
    expect((await second!)?.success).toBe(true);
  });

  it("sends a second reply with DIFFERENT text instead of sharing the first attempt", async () => {
    await mount();
    await act(async () => reads[0].resolve(ok([row("t1")])));
    const firstPending = deferred<ApiResult<TicketMessage>>();
    fixture.replyToTicket
      .mockReturnValueOnce(firstPending.promise)
      .mockResolvedValueOnce(ok({ ...storedReply, id: "msg_2" }));

    let first: Promise<ApiResult<TicketMessage>> | undefined;
    let second: Promise<ApiResult<TicketMessage>> | undefined;
    await act(async () => {
      first = hookResult?.replyToTicket("t1", "first message");
      second = hookResult?.replyToTicket("t1", "a different message");
    });

    // Keying single-flight by ticket only returned the FIRST promise for the
    // second text, so it was never sent while the composer cleared its draft.
    expect(fixture.replyToTicket).toHaveBeenCalledTimes(2);
    await act(async () => firstPending.resolve(ok(storedReply)));
    expect((await first!)?.success).toBe(true);
    await act(async () => {});
    expect((await second!)?.success).toBe(true);
  });

  it("keeps a locally appended reply when an earlier-started refresh lands without it", async () => {
    const cachedReply: TicketMessage = { ...storedReply, id: "msg_local_append" };
    localStorage.setItem(
      ticketsKeyFor("uid_a"),
      JSON.stringify([
        {
          id: "t1",
          ticketNumber: "TKT-T1",
          category: "OTHER",
          categoryLabel: "Other",
          description: "Please help",
          photos: [],
          status: "OPEN",
          priority: "normal",
          escalationLevel: 1,
          messages: [cachedReply],
          createdAt: new Date(Date.now() - 120_000).toISOString(),
        },
      ]),
    );

    await mount();
    await act(async () => reads[0].resolve(ok([row("t1")])));

    // The server snapshot carries no messages; the local one must survive.
    expect(hookResult?.tickets[0].messages?.map((m) => m.id)).toContain("msg_local_append");
  });

  it("stops showing RESOLVED after the customer replies (the server reopens it)", async () => {
    await mount();
    await act(async () =>
      reads[0].resolve(
        ok([
          {
            ...row("t1"),
            status: "RESOLVED",
            resolvedAt: "2026-12-14T09:00:00.000Z",
          },
        ]),
      ),
    );
    fixture.replyToTicket.mockResolvedValue(ok(storedReply));

    await act(async () => {
      await hookResult?.replyToTicket("t1", "Need an update please");
    });

    expect(hookResult?.tickets[0].status).toBe("IN_PROGRESS");
    expect(hookResult?.tickets[0].resolvedAt).toBeUndefined();
    expect(hookResult?.tickets[0].messages).toEqual([storedReply]);
  });

  it("keeps the thread unchanged when the server refuses the reply", async () => {
    await mount();
    await act(async () => reads[0].resolve(ok([row("t1")])));
    fixture.replyToTicket.mockResolvedValue(fail("TICKET_MESSAGE_FAILED", "server detail", true));

    let result: ApiResult<TicketMessage> | undefined;
    await act(async () => {
      result = await hookResult?.replyToTicket("t1", "hello");
    });

    expect(result?.success).toBe(false);
    expect(hookResult?.tickets[0].messages ?? []).toEqual([]);
  });

  it("refuses a reply with no verified session and never calls the transport", async () => {
    fixture.user = null;
    await mount();

    const result = await hookResult?.replyToTicket("t1", "hello");

    expect(result?.success).toBe(false);
    expect(fixture.replyToTicket).not.toHaveBeenCalled();
  });
});
