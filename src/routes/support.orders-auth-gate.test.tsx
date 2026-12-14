/**
 * Order context on the support page is account data, while the page itself
 * stays reachable to guests (guest ticket creation is intended).
 *
 *  - A guest / signed-out session must see NO cached orders and the store's
 *    `ids` must not even be read (the guest scope is the legacy unscoped key,
 *    which can still hold a previous session's orders).
 *  - `?orderId=` deep links must not preselect an order for a guest.
 *  - A verified session still gets the normal cached-order picker, and
 *    signing out hides it again.
 *
 * The real support page and the real orders store are mounted; only auth,
 * the router, the shell and the unrelated leaves are faked.
 *
 * @vitest-environment jsdom
 */
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Order } from "@/features/orders/models";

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
vi.mock("@/features/auth/state/authStore", async () => {
  const { create } = await import("zustand");
  return {
    useAuthStore: create(() => ({
      status: "guest",
      accessToken: null,
      user: null,
    })),
    // Mirrors the production selector: status + token + user identity.
    selectIsAuthenticated: (s: {
      status: string;
      accessToken: string | null;
      user: { id?: string; phone?: string } | null;
    }) => s.status === "authenticated" && !!s.accessToken && !!s.user?.id && !!s.user?.phone,
  };
});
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
    tickets: [],
    createTicket: vi.fn(),
    isSubmitting: false,
    listError: null,
    refresh: vi.fn(),
  }),
}));
vi.mock("@/features/support/components/TicketListAccordion", () => ({
  TicketListAccordion: () => null,
}));
vi.mock("@/shared/components/common/BottomSheet", () => ({
  BottomSheet: ({ open, children }: { open: boolean; children: React.ReactNode }) =>
    open ? <div>{children}</div> : null,
}));

import { Route as SupportRoute } from "./support";
import { useAuthStore } from "@/features/auth/state/authStore";
import { useOrdersStore } from "@/features/orders/state/ordersStore";

const makeOrder = (id: string, shortCode: string, storeName: string): Order =>
  ({
    id,
    shortCode,
    status: { code: "DELIVERED", label: "Delivered", kind: "completed", terminal: true },
    store: { id: `store-${id}`, name: storeName },
  }) as unknown as Order;

// Left behind by a previous session on this device (guest/legacy scope).
const PREVIOUS_SESSION_ORDER = makeOrder("ord_prev", "BGP", "Previous Session Outlet");
const OWNER_ORDER_A = makeOrder("ord_A", "BGA", "Owner Outlet A");
const OWNER_ORDER_B = makeOrder("ord_B", "BGB", "Owner Outlet B");

const Page = (SupportRoute as unknown as { options: { component: React.ComponentType } }).options
  .component;

function seedOrders(orders: Order[]) {
  useOrdersStore.setState({
    ids: orders.map((o) => o.id),
    byId: Object.fromEntries(orders.map((o) => [o.id, o])),
    activeOrderId: null,
  });
}

function signIn(id = "owner-a") {
  useAuthStore.setState({
    status: "authenticated",
    accessToken: "fixture",
    user: { id, phone: "+910000000001" },
  });
}

function signOut() {
  useAuthStore.setState({ status: "guest", accessToken: null, user: null });
}

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

async function renderPage() {
  await act(async () => root.render(<Page />));
}

async function openTicketDrawer() {
  const button = Array.from(container.querySelectorAll("button")).find((b) =>
    (b.textContent ?? "").includes("Raise support ticket"),
  );
  expect(button, "raise-ticket button missing").toBeDefined();
  await act(async () => button!.click());
}

const orderSelect = () => container.querySelector<HTMLSelectElement>("#support-related-order");
const optionValues = () => Array.from(orderSelect()?.options ?? []).map((o) => o.value);

beforeEach(() => {
  searchState.current = {};
  signOut();
  seedOrders([]);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  seedOrders([]);
});

describe("support order context is gated on the session", () => {
  it("guest: shows no cached orders and never reads the store's ids", async () => {
    seedOrders([PREVIOUS_SESSION_ORDER]);
    // Instrument the real store state: any read of `ids` is the leak.
    const state = useOrdersStore.getState();
    const cachedIds = ["ord_prev"];
    let idsReads = 0;
    Object.defineProperty(state, "ids", {
      configurable: true,
      get() {
        idsReads += 1;
        return cachedIds;
      },
    });
    const getState = vi.spyOn(useOrdersStore, "getState");

    await renderPage();
    await openTicketDrawer();

    expect(orderSelect()).toBeNull();
    expect(container.textContent).not.toContain("BGP");
    expect(container.textContent).not.toContain("Previous Session Outlet");
    expect(idsReads).toBe(0);
    expect(getState).not.toHaveBeenCalled();
  });

  it("authenticated owner: lists their cached orders; signing out hides them again", async () => {
    seedOrders([OWNER_ORDER_A, OWNER_ORDER_B]);
    signIn();

    await renderPage();
    await openTicketDrawer();

    expect(orderSelect()).not.toBeNull();
    expect(optionValues()).toEqual(["", "ord_A", "ord_B"]);
    expect(container.textContent).toContain("BGA");
    expect(container.textContent).toContain("BGB");

    await act(async () => signOut());

    expect(orderSelect()).toBeNull();
    expect(container.textContent).not.toContain("BGA");
    expect(container.textContent).not.toContain("BGB");
  });

  it("guest deep link: opens the drawer but never preselects the order", async () => {
    seedOrders([OWNER_ORDER_B]);
    searchState.current = { orderId: "ord_B" };

    await renderPage();

    expect(orderSelect()).toBeNull();
    expect(container.textContent).not.toContain("BGB");
  });

  it("authenticated deep link: preselects the linked cached order", async () => {
    seedOrders([OWNER_ORDER_A, OWNER_ORDER_B]);
    signIn();
    searchState.current = { orderId: "ord_B" };

    await renderPage();

    expect(orderSelect()?.value).toBe("ord_B");
  });
});
