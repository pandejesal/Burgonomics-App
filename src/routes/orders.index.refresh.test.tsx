/** @vitest-environment jsdom */
/**
 * Refresh / Retry are explicit user intent.
 *
 * The header refresh used to call `listOrders` without a force flag, so the
 * service served its once-per-session history cache (and its 30s failure
 * cooldown) and the spinner re-rendered the same answer. These mount the REAL
 * route and pin that both the header button and the degraded-read Retry ask
 * the repository for a server re-read.
 */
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
const okDegraded = {
  success: true,
  data: { items: [], hasMore: false, page: 1, degraded: true },
};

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

async function click(element: Element) {
  await act(async () => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

describe("orders index — explicit refresh forces a server read", () => {
  it("header Refresh re-reads after a prior successful load", async () => {
    fixture.listOrders.mockResolvedValue(okEmpty);
    await mount();

    expect(fixture.listOrders).toHaveBeenCalledTimes(1);
    // An ordinary load stays cache-eligible: no force flag.
    expect(fixture.listOrders.mock.calls[0]?.[0]?.forceRefresh).toBeUndefined();

    await click(container.querySelector('button[aria-label="Refresh orders"]')!);

    expect(fixture.listOrders).toHaveBeenCalledTimes(2);
    expect(fixture.listOrders).toHaveBeenLastCalledWith(
      expect.objectContaining({ forceRefresh: true }),
    );
  });

  it("Retry on a degraded read also forces", async () => {
    fixture.listOrders.mockResolvedValue(okDegraded);
    await mount();

    expect(container.textContent).toContain("Couldn't refresh your orders");
    const retry = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Retry"),
    );
    expect(retry).toBeDefined();

    await click(retry!);

    expect(fixture.listOrders).toHaveBeenCalledTimes(2);
    expect(fixture.listOrders).toHaveBeenLastCalledWith(
      expect.objectContaining({ forceRefresh: true }),
    );
    // The retry itself was served from cache again: the notice stays honest.
    expect(container.textContent).toContain("Couldn't refresh your orders");
  });
});
