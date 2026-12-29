/**
 * In-thread customer reply composer (Loop fix B).
 *
 * POST /tickets/message requires auth, so:
 *  - a verified session gets a composer in the expanded row,
 *  - a guest gets an honest sign-in prompt (never a failing box),
 *  - success clears the draft, failure keeps it and shows the error,
 *  - a double click shares one request.
 *
 * The REAL accordion is mounted; only the injected transport (onReply) is
 * faked, so these assert the component boundary rather than source text.
 *
 * @vitest-environment jsdom
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fail, ok, type ApiResult } from "@/core/network/http";
import type { TicketMessage } from "@/features/support/services/ticketReads";
import type { CustomerTicket } from "@/features/support/hooks/useCustomerTickets";
vi.mock("@tanstack/react-router", () => ({
  useLocation: () => ({ pathname: "/support", search: {}, searchStr: "" }),
  Link: ({
    to,
    search,
    children,
  }: {
    to: string;
    search?: { redirect?: string };
    children: React.ReactNode;
  }) => (
    <a href={search?.redirect ? `${to}?redirect=${encodeURIComponent(search.redirect)}` : to}>
      {children}
    </a>
  ),
}));

import { TicketListAccordion } from "./TicketListAccordion";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const ticket: CustomerTicket = {
  id: "tkt_1",
  ticketNumber: "TKT-1",
  category: "OTHER",
  categoryLabel: "General Query or Feedback",
  description: "Cold burger on arrival",
  photos: [],
  status: "OPEN",
  priority: "normal",
  escalationLevel: 1,
  createdAt: "2026-11-01T00:00:00.000Z",
  slaMinutes: null,
};

const storedMessage: TicketMessage = {
  id: "msg_1",
  authorName: "You",
  authorRole: "customer",
  text: "Need an update please",
  at: "2026-12-14T10:00:00.000Z",
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

async function render(props: {
  canReply?: boolean;
  onReply?: (ticketId: string, text: string) => Promise<ApiResult<TicketMessage>>;
}) {
  await act(async () =>
    root.render(
      <TicketListAccordion
        tickets={[ticket]}
        onOpenNewTicket={() => undefined}
        initialOpenId="tkt_1"
        {...props}
      />,
    ),
  );
}

const textarea = () => container.querySelector<HTMLTextAreaElement>("#ticket-reply-tkt_1");

const sendButton = () =>
  Array.from(container.querySelectorAll("button")).find((b) =>
    (b.textContent ?? "").includes("Send reply"),
  );

async function typeReply(value: string) {
  const el = textarea();
  expect(el, "reply textarea missing").not.toBeNull();
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(el, value);
    el!.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function clickSend() {
  const btn = sendButton();
  expect(btn, "send button missing").toBeDefined();
  await act(async () => btn!.click());
}

describe("ticket reply composer", () => {
  it("posts the reply through the transport and clears the draft on success", async () => {
    const onReply = vi.fn(async () => ok(storedMessage));
    await render({ canReply: true, onReply });

    await typeReply("Need an update please");
    await clickSend();

    expect(onReply).toHaveBeenCalledTimes(1);
    expect(onReply).toHaveBeenCalledWith("tkt_1", "Need an update please");
    expect(textarea()?.value).toBe("");
  });

  it("keeps the draft and shows the error when the reply fails", async () => {
    const onReply = vi.fn(async () =>
      fail("TICKET_MESSAGE_FAILED", "server detail that must not render", true),
    );
    await render({ canReply: true, onReply });

    await typeReply("Please check this");
    await clickSend();

    expect(textarea()?.value).toBe("Please check this");
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toBe("We couldn't send your reply. Please try again.");
    expect(container.textContent).not.toContain("server detail");
  });

  it("blocks a double submit while the first request is in flight", async () => {
    let resolveReply!: (value: ApiResult<TicketMessage>) => void;
    const onReply = vi.fn(
      () =>
        new Promise<ApiResult<TicketMessage>>((resolve) => {
          resolveReply = resolve;
        }),
    );
    await render({ canReply: true, onReply });

    await typeReply("One message only");
    const btn = sendButton()!;
    await act(async () => {
      btn.click();
      btn.click();
    });

    expect(onReply).toHaveBeenCalledTimes(1);

    await act(async () => resolveReply(ok(storedMessage)));
    expect(textarea()?.value).toBe("");
  });

  it("shows a sign-in prompt, not a composer, for guests", async () => {
    const onReply = vi.fn();
    await render({ canReply: false, onReply });

    expect(textarea()).toBeNull();
    expect(container.textContent).toContain("Sign in to reply");
    const link = container.querySelector<HTMLAnchorElement>('a[href*="/auth/login"]');
    expect(link).not.toBeNull();
  });
});
