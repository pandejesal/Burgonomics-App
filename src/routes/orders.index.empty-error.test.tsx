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

const okEmpty = { success: true, data: { items: [], hasMore: false, page: 1 } };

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

describe("orders error / empty states", () => {
  it("announces a load failure assertively (role=alert), not polite status", async () => {
    fixture.listOrders.mockResolvedValue({
      success: false,
      error: { code: "NETWORK", message: "raw" },
    });
    await mount();
    const alert = container.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert!.textContent).toContain("Failed to load orders");
  });

  it("search-no-results offers Clear search, which reloads unfiltered", async () => {
    fixture.listOrders.mockResolvedValue(okEmpty);
    await mount();

    const input = container.querySelector<HTMLInputElement>('input[aria-label="Search orders"]');
    expect(input).not.toBeNull();
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(input, "zzzz-no-match");
      input!.dispatchEvent(new InputEvent("input", { bubbles: true, data: "zzzz-no-match" }));
    });
    expect(input!.value).toBe("zzzz-no-match");

    // Debounce (250ms) commits the search, then the empty-results copy shows.
    await vi.waitFor(() => {
      expect(container.textContent).toContain("No orders match your search");
    });
    const clear = buttonByText("Clear search");
    expect(clear).toBeDefined();

    await act(async () => clear!.click());

    expect(input!.value).toBe("");
    await vi.waitFor(() => {
      expect(container.textContent).toContain("No active orders");
    });
    expect(fixture.listOrders).toHaveBeenLastCalledWith(expect.objectContaining({ search: "" }));
    expect(container.textContent).not.toContain("No orders match your search");
  });

  it("non-search empty state shows no Clear search button", async () => {
    fixture.listOrders.mockResolvedValue(okEmpty);
    await mount();
    expect(container.textContent).toContain("No active orders");
    expect(buttonByText("Clear search")).toBeUndefined();
  });
});
