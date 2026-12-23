/**
 * The support page used to REPLACE the saved ticket list with an error state
 * whenever a refresh failed, so an offline cold start hid the cached tickets it
 * had deliberately kept for offline reads. A non-empty cache now renders as
 * "Showing saved tickets" with the error and a Retry; only an empty cache shows
 * the error empty state.
 *
 * @vitest-environment jsdom
 */
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const state = vi.hoisted(() => ({
  tickets: [] as unknown[],
  listError: null as string | null,
  refresh: vi.fn(),
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: Record<string, unknown>) => ({
    options,
    useSearch: () => ({}),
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
    listFaqs: () => ({ success: true, data: [] }),
    listChannels: () => ({ success: true, data: [] }),
    submitFeedback: vi.fn(),
  },
}));
vi.mock("@/features/support/hooks/useCustomerTickets", () => ({
  useCustomerTickets: () => ({
    tickets: state.tickets,
    createTicket: vi.fn(),
    isSubmitting: false,
    listError: state.listError,
    refresh: state.refresh,
    replyToTicket: vi.fn(),
  }),
}));
vi.mock("@/features/support/components/CreateTicketForm", () => ({
  CreateTicketForm: () => <div data-testid="ticket-form" />,
}));
vi.mock("@/features/support/components/TicketListAccordion", () => ({
  TicketListAccordion: ({ tickets }: { tickets: unknown[] }) => (
    <div data-testid="ticket-list">{`${tickets.length} ticket(s)`}</div>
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

beforeEach(async () => {
  state.tickets = [];
  state.listError = null;
  state.refresh = vi.fn();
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

describe("support list on a failed refresh", () => {
  it("keeps the cached tickets visible with a stale banner and Retry", async () => {
    state.tickets = [{ id: "tkt_1" }, { id: "tkt_2" }];
    state.listError = "You are offline; saved tickets are shown.";
    await renderPage();

    const list = container.querySelector('[data-testid="ticket-list"]');
    expect(list).not.toBeNull();
    expect(list!.textContent).toBe("2 ticket(s)");
    expect(container.textContent).toContain("Showing saved tickets");
    expect(container.textContent).toContain("You are offline; saved tickets are shown.");
    // The error state must NOT claim the tickets are gone.
    expect(container.textContent).not.toContain("Couldn't load your tickets");

    const retry = Array.from(container.querySelectorAll("button")).find((button) =>
      /Try Again/i.test(button.textContent ?? ""),
    );
    expect(retry).toBeTruthy();
    await act(async () => retry!.click());
    expect(state.refresh).toHaveBeenCalledTimes(1);
  });

  it("shows the error empty state only when nothing is cached", async () => {
    state.tickets = [];
    state.listError = "Could not reach the ticket service.";
    await renderPage();

    expect(container.querySelector('[data-testid="ticket-list"]')).toBeNull();
    expect(container.textContent).toContain("Couldn't load your tickets");
    expect(container.textContent).not.toContain("Showing saved tickets");
  });
});
