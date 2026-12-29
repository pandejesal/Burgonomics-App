/** @vitest-environment jsdom */
/**
 * Guest reply sign-in redirect on /support:
 * a guest who opened `/support?ticketId=<id>` and expands the ticket must not
 * lose the search params after signing in. The Link's `redirect` search value
 * must carry the router-serialised search and pass `sanitizeRedirectUrl`.
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { sanitizeRedirectUrl } from "@/features/auth/utils/routeUtils";
import { validateSupportSearch } from "@/features/support/utils/supportSearch";
import type { CustomerTicket } from "@/features/support/hooks/useCustomerTickets";
import { TicketListAccordion } from "./TicketListAccordion";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const ticket: CustomerTicket = {
  id: "tkt_123",
  ticketNumber: "TKT-123",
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

let container: HTMLDivElement | null = null;
let root: Root | null = null;

async function mount(initialEntry: string) {
  const rootRoute = createRootRoute({ component: () => <Outlet /> });

  const supportRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/support",
    validateSearch: validateSupportSearch,
    component: function SupportProbe() {
      const search = supportRoute.useSearch();
      return (
        <TicketListAccordion
          tickets={[ticket]}
          onOpenNewTicket={() => undefined}
          initialOpenId={search.ticketId}
          canReply={false}
        />
      );
    },
  });

  const loginRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/auth/login",
    validateSearch: (search: Record<string, unknown>) => ({
      redirect: typeof search.redirect === "string" ? search.redirect : undefined,
    }),
    component: function LoginProbe() {
      const search = loginRoute.useSearch();
      return <div data-testid="redirect-value">{search.redirect ?? ""}</div>;
    },
  });

  const router = createRouter({
    routeTree: rootRoute.addChildren([supportRoute, loginRoute]),
    history: createMemoryHistory({ initialEntries: [initialEntry] }),
  });

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root!.render(<RouterProvider router={router} />));
  await act(async () => {
    await router.load();
  });
  return router;
}

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  container?.remove();
  container = null;
});

function signInLink(): HTMLAnchorElement {
  const anchor = Array.from(container!.querySelectorAll("a")).find((a) =>
    (a.textContent ?? "").includes("Sign in with your mobile number"),
  );
  expect(anchor, "guest sign-in link").toBeDefined();
  return anchor!;
}

function redirectParam(anchor: HTMLAnchorElement): string {
  const url = new URL(anchor.getAttribute("href") ?? "", "http://localhost");
  expect(url.pathname).toBe("/auth/login");
  return url.searchParams.get("redirect") ?? "";
}

describe("GuestReplyPrompt redirect target", () => {
  it("preserves ticketId and other /support search params in the login redirect", async () => {
    await mount("/support?ticketId=tkt_123&orderId=ord_9&topic=payment");

    const redirect = redirectParam(signInLink());
    expect(sanitizeRedirectUrl(redirect)).toBe(redirect);

    const target = new URL(redirect, "http://localhost");
    expect(target.pathname).toBe("/support");
    expect(target.searchParams.get("ticketId")).toBe("tkt_123");
    expect(target.searchParams.get("orderId")).toBe("ord_9");
    expect(target.searchParams.get("topic")).toBe("payment");
  });

  it("navigates through the router to login with the full redirect string", async () => {
    const router = await mount("/support?ticketId=tkt_123&topic=payment");
    const link = signInLink();
    const expectedRedirect = redirectParam(link);

    await act(async () => {
      link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    });

    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe("/auth/login");
    });
    const loginSearch = router.state.location.search as { redirect?: string };
    expect(loginSearch.redirect).toBe(expectedRedirect);
    const returnedParams = Object.fromEntries(
      new URL(loginSearch.redirect!, "http://localhost").searchParams,
    );
    expect(validateSupportSearch(returnedParams).ticketId).toBe("tkt_123");
    expect(container!.querySelector("[data-testid=redirect-value]")?.textContent).toBe(
      loginSearch.redirect,
    );
  });

  it("falls back to bare /support when there are no search params", async () => {
    await mount("/support");

    const expand = container!.querySelector("button[aria-expanded]");
    await act(async () => {
      expand!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(redirectParam(signInLink())).toBe("/support");
  });
});
