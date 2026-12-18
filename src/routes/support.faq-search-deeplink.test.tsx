/**
 * Support page regressions:
 *  1. FAQ search is AND across terms/fields: "gst refunds" matches an item
 *     whose question says GST and whose answer says refunds; a term that
 *     appears nowhere hides the item.
 *  2. Deep links arriving while /support is already mounted (orderId /
 *     ticketId) must still take effect, not only those present at mount.
 *
 * @vitest-environment jsdom
 */
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const searchState = vi.hoisted(() => ({ current: {} as Record<string, string> }));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: Record<string, unknown>) => ({
    options,
    useSearch: () => searchState.current,
  }),
}));
vi.mock("@/shared/layouts/AppShell", () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => <main>{children}</main>,
}));
vi.mock("@/features/orders", () => ({
  useOrdersStore: Object.assign((select: (state: unknown) => unknown) => select({ ids: [] }), {
    getState: () => ({ ids: [], byId: {} }),
  }),
}));
vi.mock("@/features/stores/state/storeStore", () => ({
  useStoreSelection: (select: (state: unknown) => unknown) =>
    select({ activeStore: null, stores: [], recentStores: [] }),
}));
vi.mock("@/features/support/repositories/SupportRepository", () => ({
  supportRepository: {
    listFaqs: () => ({
      success: true,
      data: [
        {
          id: "faq-gst",
          question: "Do the prices include GST?",
          answer: "Yes. Refunds for failed payments go to the original method.",
          category: "Billing",
        },
        {
          id: "faq-veg",
          question: "Is everything vegetarian?",
          answer: "Items are labelled veg or non-veg on the menu card.",
          category: "Food",
        },
      ],
    }),
    listChannels: () => ({ success: true, data: [] }),
    submitFeedback: vi.fn(),
  },
}));
vi.mock("@/features/support/hooks/useCustomerTickets", () => ({
  useCustomerTickets: () => ({
    tickets: [],
    createTicket: vi.fn(),
    isSubmitting: false,
    listError: null,
    refresh: vi.fn(),
  }),
}));
vi.mock("@/features/support/components/CreateTicketForm", () => ({
  CreateTicketForm: ({
    preselectedOrderId,
    initialCategory,
    initialDescription,
  }: {
    preselectedOrderId?: string;
    initialCategory?: string;
    initialDescription?: string;
  }) => (
    <div data-testid="ticket-form">
      <span data-testid="ticket-order">{preselectedOrderId ?? "no-order"}</span>
      <span data-testid="ticket-category">{initialCategory ?? "none"}</span>
      <span data-testid="ticket-description">{initialDescription ?? "none"}</span>
    </div>
  ),
}));
vi.mock("@/features/support/components/TicketListAccordion", () => ({
  TicketListAccordion: ({ initialOpenId }: { initialOpenId?: string }) => (
    <div data-testid="ticket-list">{initialOpenId ?? "none"}</div>
  ),
}));
vi.mock("@/shared/components/common/BottomSheet", () => ({
  BottomSheet: ({ open, children }: { open: boolean; children: React.ReactNode }) =>
    open ? <div>{children}</div> : null,
}));

import { Route as SupportRoute } from "./support";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let Page: React.ComponentType;

async function renderPage() {
  await act(async () => root.render(<Page />));
}

async function setFaqQuery(value: string) {
  const input = container.querySelector<HTMLInputElement>('input[type="search"]');
  expect(input).not.toBeNull();
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(input, value);
    input!.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(async () => {
  searchState.current = {};
  vi.spyOn(console, "error").mockImplementation(() => {});
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  Page = (SupportRoute as unknown as { options: { component: React.ComponentType } }).options
    .component;
  await renderPage();
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe("FAQ multi-term search", () => {
  it("matches when every term appears across question/answer/category", async () => {
    await setFaqQuery("gst refunds");
    expect(container.textContent).toContain("Do the prices include GST?");
    expect(container.textContent).not.toContain("Is everything vegetarian?");
  });

  it("hides items when any term appears nowhere", async () => {
    await setFaqQuery("gst teleportation");
    expect(container.textContent).toContain("No matching FAQs");
    expect(container.textContent).not.toContain("Do the prices include GST?");
  });
});

describe("deep links while mounted", () => {
  it("opens the ticket drawer for an orderId that arrives after mount (guest: no order preselected)", async () => {
    expect(container.querySelector('[data-testid="ticket-form"]')).toBeNull();

    searchState.current = { orderId: "ord-9" };
    await renderPage();

    const form = container.querySelector('[data-testid="ticket-form"]');
    expect(form).not.toBeNull();
    // Guest session: the drawer opens, but order context stays hidden.
    expect(form!.querySelector('[data-testid="ticket-order"]')!.textContent).toBe("no-order");
  });

  it("expands the deep-linked ticket that arrives after mount", async () => {
    expect(container.querySelector('[data-testid="ticket-list"]')!.textContent).toBe("none");

    searchState.current = { ticketId: "tkt-42" };
    await renderPage();

    expect(container.querySelector('[data-testid="ticket-list"]')!.textContent).toBe("tkt-42");
  });
});

// W7-R1-F7 — payment.tsx sends `?topic=payment&paymentId=…&message=…`, and the
// search validator parsed `message` while this route discarded it. The failure
// text (what went wrong) must reach the ticket form as plain, bounded text.
describe("payment failure deep link", () => {
  it("prefills the payment ticket with the reference and the reported failure", async () => {
    searchState.current = {
      topic: "payment",
      paymentId: "pay_9",
      message: "Card declined <b>twice</b>",
    };
    await renderPage();

    const form = container.querySelector('[data-testid="ticket-form"]');
    expect(form).not.toBeNull();
    expect(form!.querySelector('[data-testid="ticket-category"]')!.textContent).toBe(
      "PAYMENT_ISSUE",
    );
    const description = form!.querySelector('[data-testid="ticket-description"]')!.textContent!;
    expect(description).toContain("pay_9");
    expect(description).toContain("What went wrong: Card declined <b>twice</b>");
    // Rendered as text: React never interprets markup from a URL param.
    expect(form!.querySelector('[data-testid="ticket-description"] b')).toBeNull();
  });

  it("opens the drawer from a message-only link and bounds the text", async () => {
    searchState.current = { topic: "payment", message: `${"x".repeat(600)}\nwith\nnewlines` };
    await renderPage();

    const form = container.querySelector('[data-testid="ticket-form"]');
    expect(form).not.toBeNull();
    const description = form!.querySelector('[data-testid="ticket-description"]')!.textContent!;
    // No gateway reference: the honest no-id opening sentence plus the report.
    expect(description).toContain("Something went wrong while I was paying");
    // Bounded to the 500-character cap and free of the injected newlines.
    const reported = description.split("What went wrong: ")[1];
    expect(reported).toMatch(/^x{500}$/);
  });

  it("leaves an ordinary support visit unprefilled", async () => {
    await renderPage();
    expect(container.querySelector('[data-testid="ticket-form"]')).toBeNull();
  });
});
