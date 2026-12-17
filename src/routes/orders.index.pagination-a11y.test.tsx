/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({ listOrders: vi.fn() }));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: Record<string, unknown>) => ({ options }),
  useNavigate: () => vi.fn(),
  Link: ({ children, to }: { children: React.ReactNode; to: string }) => (
    <a href={to}>{children}</a>
  ),
}));
vi.mock("@/shared/layouts/AppShell", () => ({
  AppShell: ({
    children,
    rightSlot,
  }: {
    children: React.ReactNode;
    rightSlot?: React.ReactNode;
  }) => (
    <main>
      {rightSlot}
      {children}
    </main>
  ),
}));
vi.mock("@/features/auth/components/ProtectedRoute", () => ({
  ProtectedRoute: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock("@/features/orders", () => ({
  orderRepository: { listOrders: fixture.listOrders },
  OrderHistoryCard: ({ order }: { order: { id: string } }) => <article>Order {order.id}</article>,
}));
vi.mock("@/core/state/appConfigStore", () => ({
  selectObservedOffline: (s: {
    isOnline: boolean;
    connectionStatusKnown?: boolean;
    browserOnlineEvidence?: boolean | null;
  }) => !s.isOnline && (s.connectionStatusKnown === true || s.browserOnlineEvidence === false),
  useAppConfig: (select: (state: unknown) => unknown) => select({ isOnline: true }),
}));
vi.mock("@/shared/hooks/useHydrated", () => ({ useHydrated: () => true }));
vi.mock("@/core/services/haptics", () => ({
  HapticService: {
    impact: vi.fn().mockResolvedValue(undefined),
    selection: vi.fn().mockResolvedValue(undefined),
  },
}));
vi.mock("@/core/services/audio", () => ({ AudioService: { playClick: vi.fn() } }));
vi.mock("@/shared/hooks/useOnlineStatus", () => ({ useOnlineStatus: vi.fn() }));

import { Route as OrdersRoute } from "./orders.index";

const okPage = (ids: string[], hasMore: boolean, page: number) => ({
  success: true,
  data: { items: ids.map((id) => ({ id })), hasMore, page },
});

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

async function mount() {
  const Page = (OrdersRoute as { options: { component: React.ComponentType } }).options.component;
  await act(async () => root.render(<Page />));
}

function buttonByText(label: string) {
  return Array.from(container.querySelectorAll("button")).find((n) =>
    n.textContent?.includes(label),
  );
}

async function loadMore() {
  await vi.waitFor(() => expect(buttonByText("Load Older Feasts")).toBeDefined());
  await act(async () => buttonByText("Load Older Feasts")!.click());
}

describe("orders pagination append + announcement", () => {
  it("does not duplicate a row when page 2 overlaps page 1, and announces only fresh rows", async () => {
    fixture.listOrders.mockImplementation(async (args: { page: number }) =>
      args.page === 2 ? okPage(["ord_1", "ord_2"], false, 2) : okPage(["ord_1"], true, 1),
    );
    await mount();
    await vi.waitFor(() => expect(container.textContent).toContain("Order ord_1"));

    await loadMore();

    await vi.waitFor(() => expect(container.textContent).toContain("Order ord_2"));
    expect(container.textContent?.match(/ord_1/g)).toHaveLength(1);
    expect(container.querySelector('[role="status"]')?.textContent).toBe("1 more order loaded.");
  });

  it("announces the count of newly appended orders on a clean page 2", async () => {
    fixture.listOrders.mockImplementation(async (args: { page: number }) =>
      args.page === 2 ? okPage(["ord_2", "ord_3"], false, 2) : okPage(["ord_1"], true, 1),
    );
    await mount();
    await vi.waitFor(() => expect(container.textContent).toContain("Order ord_1"));

    await loadMore();

    await vi.waitFor(() => expect(container.textContent).toContain("Order ord_3"));
    expect(container.textContent?.match(/ord_2/g)).toHaveLength(1);
    expect(container.querySelector('[role="status"]')?.textContent).toBe("2 more orders loaded.");
  });
});
