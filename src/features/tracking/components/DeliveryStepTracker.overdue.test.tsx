/** @vitest-environment jsdom */
/**
 * P-55 code-side leftovers:
 *  - profile.notifications `?ref=` resolution navigates with `replace: true`
 *    (pressing Back must not return to the redirecting screen and loop), while
 *    user-tapped inbox rows still push normally.
 *  - usePorterLiveTracking derives a signed ETA from `estimatedAt` instead of
 *    clamping past estimates to 0, and DeliveryStepTracker renders a negative
 *    ETA honestly as overdue (zero stays "Due now", positive stays "N mins").
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  searchRef: undefined as string | undefined,
  resolveRef: vi.fn(),
  refresh: vi.fn(async () => ({ success: true as const })),
  items: [] as Array<Record<string, unknown>>,
}));

vi.mock("@tanstack/react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-router")>();
  return {
    ...actual,
    useNavigate: () => mocks.navigate,
    createFileRoute: (path: string) => (opts: Record<string, unknown>) => ({
      ...opts,
      options: opts,
      _$path: path,
      useSearch: () => ({ ref: mocks.searchRef }),
    }),
  };
});

vi.mock("@/features/auth/components/ProtectedRoute", () => ({
  ProtectedRoute: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock("@/shared/layouts/AppShell", () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock("@/shared/components/feedback/EmptyState", () => ({
  EmptyState: ({ title }: { title: string }) => <div>{title}</div>,
}));

vi.mock("@/features/notifications/components/NotificationRow", () => ({
  NotificationRow: ({ onRead }: { notification: { id: string }; onRead: () => void }) => (
    <button type="button" onClick={onRead}>
      open-row
    </button>
  ),
}));

vi.mock("@/features/notifications/state/notificationsStore", () => ({
  useNotificationsStore: (selector: (s: unknown) => unknown) =>
    selector({ items: mocks.items, unreadCount: 0 }),
}));

vi.mock("@/features/notifications/repositories/NotificationRepository", () => ({
  notificationRepository: {
    refresh: () => mocks.refresh(),
    markAllRead: vi.fn(async () => ({ success: true })),
    markRead: vi.fn(async () => undefined),
    remove: vi.fn(async () => undefined),
  },
}));

vi.mock("@/features/notifications/utils/notificationRouting", () => ({
  parseNotificationRefSearch: (search: Record<string, unknown>) => search,
  parseStoredNotificationTarget: () => ({
    to: "/support",
    search: { ticket: "t-1" },
  }),
}));

vi.mock("@/features/notifications/services/notificationInbox", () => ({
  resolveNotificationRefNavigation: (ref: string) => mocks.resolveRef(ref),
}));

import { Route } from "../../../routes/profile.notifications";
import { DeliveryStepTracker } from "./DeliveryStepTracker";
import {
  getTrackingStateFromOrder,
  type PorterTrackingState,
} from "../hooks/usePorterLiveTracking";
import type { Order } from "@/features/orders";

const NotificationsPage = Route.options.component as () => React.ReactElement;

let root: Root | null = null;
let host: HTMLDivElement | null = null;

async function mount(ui: React.ReactElement) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(ui);
  });
  return host;
}

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  host = null;
  document.body.innerHTML = "";
});

beforeEach(() => {
  mocks.navigate.mockReset();
  mocks.resolveRef.mockReset();
  mocks.refresh.mockClear();
  mocks.searchRef = undefined;
  mocks.items = [];
});

const tracking = (over: Partial<PorterTrackingState> = {}): PorterTrackingState => ({
  currentStage: 3,
  stageName: "Out for Delivery",
  stageDescription: "Your courier is on the way.",
  etaMinutes: 20,
  storeLocation: null,
  dropLocation: null,
  riderLocation: null,
  partnerName: "Courier",
  isDineIn: false,
  isTakeawayOrDineIn: false,
  isDelivered: false,
  isCancelled: false,
  isReconnecting: false,
  paymentState: "paid",
  awaitingCourier: false,
  ...over,
});

const pastOrder = (minutesAgo: number) =>
  ({
    id: "ord_overdue",
    fulfillment: "delivery",
    payment: { status: "paid" },
    status: {
      code: "OUT_FOR_DELIVERY",
      label: "Out for delivery",
      kind: "in_progress",
      terminal: false,
    },
    estimatedAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
  }) as unknown as Order;

describe("profile.notifications — ?ref= redirect replaces history entry", () => {
  it("navigates to support with replace: true when resolving ?ref=", async () => {
    mocks.searchRef = "inbox_doc_1";
    mocks.resolveRef.mockResolvedValue({ to: "/support", search: { orderId: "ord_9" } });

    await mount(<NotificationsPage />);

    expect(mocks.navigate).toHaveBeenCalledTimes(1);
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: "/support",
      search: { orderId: "ord_9" },
      replace: true,
    });
  });

  it("navigates to order tracking with replace: true when resolving ?ref=", async () => {
    mocks.searchRef = "inbox_doc_2";
    mocks.resolveRef.mockResolvedValue({
      to: "/orders/$orderId/track",
      params: { orderId: "ord_42" },
    });

    await mount(<NotificationsPage />);

    expect(mocks.navigate).toHaveBeenCalledTimes(1);
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: "/orders/$orderId/track",
      params: { orderId: "ord_42" },
      replace: true,
    });
  });

  it("stays on the notification centre without navigating for the fallback target", async () => {
    mocks.searchRef = "missing_doc";
    mocks.resolveRef.mockResolvedValue({ to: "/profile/notifications" });

    await mount(<NotificationsPage />);

    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it("does not use replace: true for a deliberate tap on an inbox row", async () => {
    mocks.items = [
      {
        id: "n1",
        title: "Ticket update",
        category: "support",
        read: true,
        deeplink: "/support?ticket=t-1",
      },
    ];

    const container = await mount(<NotificationsPage />);
    const rowButton = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent === "open-row",
    )!;
    expect(rowButton).toBeTruthy();
    await act(async () => {
      rowButton.click();
    });

    expect(mocks.navigate).toHaveBeenCalledTimes(1);
    expect(mocks.navigate.mock.calls[0][0]).not.toHaveProperty("replace", true);
  });
});

describe("P-55 overdue ETA — hook derivation and DeliveryStepTracker copy", () => {
  it("derives a negative etaMinutes when estimatedAt is in the past", () => {
    const state = getTrackingStateFromOrder(pastOrder(5));
    expect(state.etaMinutes).not.toBeNull();
    expect(state.etaMinutes!).toBeLessThanOrEqual(-4);
    expect(state.etaMinutes!).toBeGreaterThanOrEqual(-6);
  });

  it("keeps etaMinutes at zero when estimatedAt is essentially now", () => {
    const order = {
      ...pastOrder(0),
      estimatedAt: new Date(Date.now() - 10_000).toISOString(),
    } as unknown as Order;
    const state = getTrackingStateFromOrder(order);
    expect(state.etaMinutes).toBe(0);
  });

  it("renders a negative ETA prop as overdue, not 'Due now'", async () => {
    const container = await mount(<DeliveryStepTracker tracking={tracking({ etaMinutes: -7 })} />);
    expect(container.textContent).toContain("Overdue by 7 min");
    expect(container.textContent).not.toContain("Due now");
  });

  it("renders the real hook-derived past estimate end-to-end as overdue", async () => {
    const state = getTrackingStateFromOrder(pastOrder(12));
    const container = await mount(<DeliveryStepTracker tracking={state} />);
    expect(container.textContent).toMatch(/Overdue by 1[12] min/);
    expect(container.textContent).not.toContain("Due now");
  });

  it("still renders zero as 'Due now' and positive ETA as minutes", async () => {
    const zeroContainer = await mount(
      <DeliveryStepTracker tracking={tracking({ etaMinutes: 0 })} />,
    );
    expect(zeroContainer.textContent).toContain("Due now");
    expect(zeroContainer.textContent).not.toContain("Overdue");

    await act(async () => {
      root!.render(<DeliveryStepTracker tracking={tracking({ etaMinutes: 15 })} />);
    });
    expect(zeroContainer.textContent).toContain("15 mins");
    expect(zeroContainer.textContent).not.toContain("Overdue");
    expect(zeroContainer.textContent).not.toContain("Due now");
  });
});
