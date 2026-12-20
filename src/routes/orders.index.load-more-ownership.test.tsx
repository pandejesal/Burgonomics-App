/** @vitest-environment jsdom */
/**
 * Load-more ownership across an in-place account switch.
 *
 * The uid reset clears `loadingMore` while the previous account's page-2
 * request is still in flight. Without an ownership token the abandoned
 * request's `finally` cleared the flag again after the NEW account's page-2
 * request had started, re-enabling the button; a third click then fired an
 * overlapping page-2 fetch from a stale closure and appended the same rows
 * under duplicate keys. The fix gives every loadMore (and the uid reset) a
 * sequence token: only the newest loadMore may append or clear the flag.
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

/** Flush the then/catch/finally chain so a deferred resolution reaches the DOM. */
async function settle() {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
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

async function click(el: Element | null) {
  if (!el) throw new Error("click target missing");
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await Promise.resolve();
  });
}

const byText = (container: HTMLElement, text: string) =>
  Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.trim() === text) ??
  null;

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

describe("order history load-more ownership", () => {
  it("keeps the button owned by the newest loadMore after a uid switch and appends page 2 once", async () => {
    const aPage1 = deferred<Res>();
    const aPage2 = deferred<Res>();
    const bPage1 = deferred<Res>();
    const bPage2 = deferred<Res>();
    listOrders
      .mockReturnValueOnce(aPage1.promise as never)
      .mockReturnValueOnce(aPage2.promise as never)
      .mockReturnValueOnce(bPage1.promise as never)
      .mockReturnValueOnce(bPage2.promise as never);

    const { container, unmount } = await mount();

    aPage1.resolve(ok(["ord_A_1"], true, 1));
    await settle();
    expect(cardIds(container)).toEqual(["ord_A_1"]);

    // A starts page 2; it is still in flight when the account switches.
    await click(byText(container, "Load Older Feasts"));
    expect(byText(container, "Loading more…")).not.toBeNull();

    await act(async () => {
      useAuthStore.setState({ user: { id: "uid-B", phone: "+910000000002" } });
    });
    await settle();

    // B's page 1 lands, then B starts its own page 2.
    bPage1.resolve(ok(["ord_B_1"], true, 1));
    await settle();
    expect(cardIds(container)).toEqual(["ord_B_1"]);

    await click(byText(container, "Load Older Feasts"));
    expect(byText(container, "Loading more…")).not.toBeNull();

    // A's abandoned page-2 settles: it must neither append rows nor clear
    // the flag while B's page-2 request is still pending.
    aPage2.resolve(ok(["ord_A_2"], false, 2));
    await settle();

    expect(cardIds(container)).toEqual(["ord_B_1"]);
    expect(cardIds(container)).not.toContain("ord_A_2");
    expect(byText(container, "Load Older Feasts")).toBeNull();
    const pendingButton = byText(container, "Loading more…") as HTMLButtonElement | null;
    expect(pendingButton).not.toBeNull();
    expect(pendingButton?.disabled).toBe(true);

    // Another click while B's request is pending must not start a second
    // overlapping page-2 request (even if the event is forced through).
    const callsBefore = listOrders.mock.calls.length;
    await click(pendingButton);
    expect(listOrders.mock.calls.length).toBe(callsBefore);

    bPage2.resolve(ok(["ord_B_2"], false, 2));
    await settle();

    // Page 2 appears exactly once, with no duplicate rows/keys, and the
    // exhausted list hides the button.
    expect(cardIds(container)).toEqual(["ord_B_1", "ord_B_2"]);
    expect(cardIds(container).filter((id) => id === "ord_B_1")).toHaveLength(1);
    expect(cardIds(container).filter((id) => id === "ord_B_2")).toHaveLength(1);
    expect(byText(container, "Load Older Feasts")).toBeNull();
    expect(byText(container, "Loading more…")).toBeNull();

    await unmount();
  });

  it("fences an ABA return to the SAME uid: a stale page 2 cannot clear the newer request's flag", async () => {
    // The uid-switch case above is blocked by the uid comparison alone. Here
    // the account leaves and comes back to the same uid, so identity matches
    // again and only the sequence/generation tokens can tell the abandoned
    // page-2 request (#1) from the one started after the return (#2).
    const aPage1 = deferred<Res>();
    const aPage2First = deferred<Res>();
    const bPage1 = deferred<Res>();
    const aPage1Again = deferred<Res>();
    const aPage2Second = deferred<Res>();
    listOrders
      .mockReturnValueOnce(aPage1.promise as never)
      .mockReturnValueOnce(aPage2First.promise as never)
      .mockReturnValueOnce(bPage1.promise as never)
      .mockReturnValueOnce(aPage1Again.promise as never)
      .mockReturnValueOnce(aPage2Second.promise as never);

    const { container, unmount } = await mount();

    aPage1.resolve(ok(["ord_A_1"], true, 1));
    await settle();
    expect(cardIds(container)).toEqual(["ord_A_1"]);

    // A starts page 2 (#1); it stays in flight across B and back to A.
    await click(byText(container, "Load Older Feasts"));
    expect(byText(container, "Loading more…")).not.toBeNull();

    await act(async () => {
      useAuthStore.setState({ user: { id: "uid-B", phone: "+910000000002" } });
    });
    await settle();
    await act(async () => {
      useAuthStore.setState({ user: { id: "uid-A", phone: "+910000000001" } });
    });
    await settle();

    // A's fresh page 1 lands, then A starts page 2 (#2).
    aPage1Again.resolve(ok(["ord_A_1b"], true, 1));
    await settle();
    expect(cardIds(container)).toEqual(["ord_A_1b"]);

    await click(byText(container, "Load Older Feasts"));
    expect(byText(container, "Loading more…")).not.toBeNull();

    // The abandoned same-uid page 2 (#1) settles: it must neither append its
    // rows nor clear the flag while #2 is pending. Removing the seq check
    // from the `finally` ownership test re-enables the button here.
    aPage2First.resolve(ok(["ord_A_2_stale"], false, 2));
    await settle();

    expect(cardIds(container)).toEqual(["ord_A_1b"]);
    expect(cardIds(container)).not.toContain("ord_A_2_stale");
    const pendingButton = byText(container, "Loading more…") as HTMLButtonElement | null;
    expect(pendingButton).not.toBeNull();
    expect(pendingButton?.disabled).toBe(true);

    const callsBefore = listOrders.mock.calls.length;
    await click(pendingButton);
    expect(listOrders.mock.calls.length).toBe(callsBefore);

    aPage2Second.resolve(ok(["ord_A_2"], false, 2));
    await settle();

    expect(cardIds(container)).toEqual(["ord_A_1b", "ord_A_2"]);
    expect(cardIds(container).filter((id) => id === "ord_A_2")).toHaveLength(1);
    expect(byText(container, "Load Older Feasts")).toBeNull();
    expect(byText(container, "Loading more…")).toBeNull();

    await unmount();
  });
});
