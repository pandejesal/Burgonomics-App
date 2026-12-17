/**
 * Support page regressions:
 *  1. FAQ disclosure must wire button -> panel (aria-controls/id/region), not
 *     aria-expanded alone.
 *  2. A thrown feedback submit must show a safe inline error and release the
 *     busy button, not strand it spinning with an unhandled rejection.
 *
 * @vitest-environment jsdom
 */
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({ submitFeedback: vi.fn() }));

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
    listFaqs: () => ({
      success: true,
      data: [
        {
          id: "faq-gst",
          question: "Do the prices include GST?",
          answer: "No, prices exclude GST; 5% GST is added at checkout.",
          category: "Billing",
        },
      ],
    }),
    listChannels: () => ({ success: true, data: [] }),
    submitFeedback: fixture.submitFeedback,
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
vi.mock("@/features/support/components/CreateTicketForm", () => ({ CreateTicketForm: () => null }));
vi.mock("@/features/support/components/TicketListAccordion", () => ({
  TicketListAccordion: () => null,
}));
vi.mock("@/shared/components/common/BottomSheet", () => ({
  BottomSheet: ({ open, children }: { open: boolean; children: React.ReactNode }) =>
    open ? <div>{children}</div> : null,
}));

import { Route as SupportRoute } from "./support";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(async () => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const Page = (SupportRoute as unknown as { options: { component: React.ComponentType } }).options
    .component;
  await act(async () => root.render(<Page />));
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

const buttonByText = (text: string) =>
  Array.from(container.querySelectorAll("button")).find(
    (b) => (b.textContent ?? "").trim() === text,
  );

describe("FAQ disclosure a11y wiring", () => {
  it("links the expand button to its panel via aria-controls/labellledby", async () => {
    const button = Array.from(container.querySelectorAll("button")).find((b) =>
      (b.textContent ?? "").includes("Do the prices include GST?"),
    );
    expect(button).toBeTruthy();
    expect(button!.getAttribute("aria-expanded")).toBe("false");
    const controls = button!.getAttribute("aria-controls");
    expect(controls).toBeTruthy();

    await act(async () => button!.click());

    expect(button!.getAttribute("aria-expanded")).toBe("true");
    const panel = document.getElementById(controls!);
    expect(panel).not.toBeNull();
    expect(panel!.getAttribute("role")).toBe("region");
    expect(panel!.getAttribute("aria-labelledby")).toBe(button!.id);
    expect(button!.id).toBeTruthy();
    expect(panel!.textContent).toContain("added at checkout");
  });
});

describe("FeedbackForm thrown submit", () => {
  it("shows a safe error and re-enables the button instead of sticking busy", async () => {
    fixture.submitFeedback.mockRejectedValue(new Error("RAW PRIVATE DIAGNOSTIC"));

    await act(async () => buttonByText("Feedback")!.click());
    const star = container.querySelector<HTMLButtonElement>('button[aria-label="3 stars"]');
    expect(star).not.toBeNull();
    await act(async () => star!.click());

    const form = container.querySelector("form");
    expect(form).not.toBeNull();
    await act(async () => {
      form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    const alert = container.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert!.textContent).toContain("Something went wrong. Please try again.");
    expect(container.textContent).not.toContain("RAW PRIVATE DIAGNOSTIC");

    const submit = Array.from(container.querySelectorAll("button")).find((b) =>
      (b.textContent ?? "").includes("Send feedback"),
    );
    expect(submit).toBeTruthy();
    expect(submit!.hasAttribute("disabled")).toBe(false);
    expect(submit!.getAttribute("aria-busy")).toBeNull();
  });
});
