/** @vitest-environment jsdom */
/**
 * Account switch while the order-history page stays mounted.
 *
 * The page kept its rows / pagination / error in plain local state and keyed
 * its load effect on filters only, so an in-place switch on a shared device
 * kept showing the previous account's orders and let a late response started
 * under that account paint the new one's list.
 *
 * Mounts the REAL route; only the repository, auth store, shell and router
 * leaves are faked. The auth store is a real zustand store so the switch
 * actually re-renders subscribers.
 */
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

vi.mock("@tanstack/react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-router")>();
  return {
    ...actual,
    useNavigate: () => vi.fn(),
    Link: ({ to, children, ...rest }: any) => (
      <a href={String(to)} {...rest}>
        {children}
      </a>
    ),
    // Standalone mount: the route object normally reads params from the
    // router context, which does not exist outside a <RouterProvider>.
    createFileRoute: (path: string) => (opts: any) => ({
      ...opts,
      options: opts,
      useParams: () => ({}),
      useSearch: () => ({}),
      useNavigate: () => vi.fn(),
      _$path: path,
    }),
  };
});

vi.mock("@/features/auth/components/ProtectedRoute", () => ({
  ProtectedRoute: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock("@/shared/layouts/AppShell", () => ({
  AppShell: ({
    children,
    rightSlot,
  }: {
    children: React.ReactNode;
    rightSlot?: React.ReactNode;
  }) => (
    <div>
      {rightSlot ? <div data-testid="appshell-right">{rightSlot}</div> : null}
      {children}
    </div>
  ),
}));

vi.mock("@/core/state/appConfigStore", () => ({
  selectObservedOffline: (s: {
    isOnline: boolean;
    connectionStatusKnown?: boolean;
    browserOnlineEvidence?: boolean | null;
  }) => !s.isOnline && (s.connectionStatusKnown === true || s.browserOnlineEvidence === false),
  useAppConfig: (selector: (s: { isOnline: boolean }) => unknown) => selector({ isOnline: true }),
}));

// A real subscribing auth store: the account switch must be a real store
// change, not a static shim that never re-renders the page.
vi.mock("@/features/auth/state/authStore", async () => {
  const { create } = await import("zustand");
  const useAuthStore = create<{
    status: string;
    accessToken: string | null;
    user: { id: string; phone: string } | null;
  }>(() => ({ status: "authenticated", accessToken: "fixture", user: null }));
  return {
    useAuthStore,
    selectIsAuthenticated: (s: {
      status: string;
      accessToken: string | null;
      user: { id?: string; phone?: string } | null;
    }) => s.status === "authenticated" && !!s.accessToken && !!s.user?.id && !!s.user?.phone,
  };
});

// Lightweight barrel mock: the route only needs the repository and the card.
vi.mock("@/features/orders", () => ({
  orderRepository: { listOrders: vi.fn() },
  OrderHistoryCard: ({ order }: { order: { id: string } }) => (
    <div data-testid="order-card">{order.id}</div>
  ),
}));

import { orderRepository } from "@/features/orders";
import { useAuthStore } from "@/features/auth/state/authStore";
import { Route } from "./orders.index";

const Page = (Route as unknown as { options: { component: React.ComponentType } }).options
  .component;

type Res =
  | {
      success: true;
      data: { items: Array<{ id: string }>; hasMore: boolean; page: number; pageSize: number };
    }
  | { success: false; error: { code: string; message: string } };

const ok = (ids: string[], hasMore = false, page = 1): Res => ({
  success: true,
  data: { items: ids.map((id) => ({ id })), hasMore, page, pageSize: 10 },
});

const currentUid = () => useAuthStore.getState().user?.id ?? null;

const listOrders = vi.mocked(orderRepository.listOrders);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function settle() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function mount() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<Page />);
  });
  // useHydrated flips true in an effect; this second pass starts the load.
  await settle();
  return {
    container,
    unmount: async () => {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    },
  };
}

const cardIds = (container: HTMLElement) =>
  Array.from(container.querySelectorAll('[data-testid="order-card"]')).map((n) => n.textContent);

beforeEach(() => {
  listOrders.mockReset();
  useAuthStore.setState({
    status: "authenticated",
    accessToken: "fixture",
    user: { id: "uid-A", phone: "+910000000001" },
  });
});

afterEach(() => {
  document.body.innerHTML = "";
});

describe("order history across an in-place account switch", () => {
  it("drops the previous account's rows and loads the new account's list on a uid change", async () => {
    // The repository answers for whoever is signed in at call time; account B
    // cannot see account A's orders.
    listOrders.mockImplementation((async () =>
      currentUid() === "uid-A" ? ok(["ord_A_1", "ord_A_2"]) : ok(["ord_B_1"])) as never);

    const { container, unmount } = await mount();
    expect(cardIds(container)).toEqual(["ord_A_1", "ord_A_2"]);

    await act(async () => {
      useAuthStore.setState({ user: { id: "uid-B", phone: "+910000000002" } });
    });
    await settle();

    expect(cardIds(container)).toEqual(["ord_B_1"]);
    expect(cardIds(container)).not.toContain("ord_A_1");
    expect(listOrders).toHaveBeenLastCalledWith(expect.objectContaining({ page: 1 }));
    await unmount();
  });

  it("ignores a late response that started under the previous account", async () => {
    const aLoad = deferred<Res>();
    const bLoad = deferred<Res>();
    listOrders.mockImplementation((() =>
      currentUid() === "uid-A" ? aLoad.promise : bLoad.promise) as never);

    const { container, unmount } = await mount();
    // A's page-1 read is still in flight when the account changes.
    expect(cardIds(container)).toEqual([]);

    await act(async () => {
      useAuthStore.setState({ user: { id: "uid-B", phone: "+910000000002" } });
    });
    await settle();

    bLoad.resolve(ok(["ord_B_1"]));
    await settle();
    expect(cardIds(container)).toEqual(["ord_B_1"]);

    // A's response lands after B's: it must never write B's list.
    aLoad.resolve(ok(["ord_A_late"]));
    await settle();

    expect(cardIds(container)).toEqual(["ord_B_1"]);
    expect(container.textContent).not.toContain("ord_A_late");
    await unmount();
  });

  it("keeps the same user's list across a token/phone refresh", async () => {
    listOrders.mockResolvedValueOnce(ok(["ord_A_1"]) as never);

    const { container, unmount } = await mount();
    expect(cardIds(container)).toEqual(["ord_A_1"]);

    // Same uid, refreshed profile fields: this is NOT an identity change.
    await act(async () => {
      useAuthStore.setState({
        accessToken: "refreshed",
        user: { id: "uid-A", phone: "+910000000099" },
      });
    });
    await settle();

    expect(cardIds(container)).toEqual(["ord_A_1"]);
    expect(listOrders).toHaveBeenCalledTimes(1);
    await unmount();
  });
});
