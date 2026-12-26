/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  items: [] as unknown[],
  unreadCount: 0,
  refresh: vi.fn(),
  markAllRead: vi.fn(),
  markRead: vi.fn(async (_id: string) => undefined),
  remove: vi.fn(async (_id: string) => undefined),
}));

vi.mock("@tanstack/react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-router")>();
  return {
    ...actual,
    useNavigate: () => vi.fn(),
    createFileRoute: (path: string) => (opts: Record<string, unknown>) => ({
      ...opts,
      options: opts,
      _$path: path,
      useSearch: () => ({}),
    }),
  };
});

vi.mock("@/features/auth/components/ProtectedRoute", () => ({
  ProtectedRoute: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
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
      {rightSlot}
      {children}
    </div>
  ),
}));

vi.mock("@/shared/components/feedback/EmptyState", () => ({
  EmptyState: ({ title, description }: { title: string; description?: string }) => (
    <div role="status">
      <p>{title}</p>
      {description ? <p>{description}</p> : null}
    </div>
  ),
}));

vi.mock("@/features/notifications/components/NotificationRow", () => ({
  NotificationRow: ({ notification }: { notification: { title?: string } }) => (
    <div>{notification.title ?? "notification row"}</div>
  ),
}));

vi.mock("@/features/notifications/state/notificationsStore", () => ({
  useNotificationsStore: (selector: (s: { items: unknown[]; unreadCount: number }) => unknown) =>
    selector({ items: mocks.items, unreadCount: mocks.unreadCount }),
}));

vi.mock("@/features/notifications/repositories/NotificationRepository", () => ({
  notificationRepository: {
    refresh: () => mocks.refresh(),
    markAllRead: () => mocks.markAllRead(),
    markRead: (id: string) => mocks.markRead(id),
    remove: (id: string) => mocks.remove(id),
  },
}));

vi.mock("@/features/notifications/utils/notificationRouting", () => ({
  parseNotificationRefSearch: () => ({}),
  parseStoredNotificationTarget: () => null,
}));

vi.mock("@/features/notifications/services/notificationInbox", () => ({
  resolveNotificationRefNavigation: vi.fn(async () => ({ to: "/profile/notifications" })),
}));

import { Route } from "./profile.notifications";

const Page = Route.options.component as () => React.ReactElement;

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function mount() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<Page />);
  });
  return {
    container,
    unmount: () =>
      act(async () => {
        root.unmount();
      }).then(() => container.remove()),
  };
}

beforeEach(() => {
  mocks.items = [];
  mocks.unreadCount = 0;
  mocks.refresh.mockReset();
  mocks.markAllRead.mockReset();
  mocks.markRead.mockClear();
  mocks.remove.mockClear();
});

describe("profile.notifications — loading and mark-all edge cases", () => {
  it("announces loading instead of a false empty state while the inbox loads", async () => {
    const pending = deferred<{ success: true }>();
    mocks.refresh.mockReturnValue(pending.promise);

    const { container, unmount } = await mount();
    expect(container.textContent).toContain("Loading notifications…");
    expect(container.textContent).not.toContain("No notifications");

    await act(async () => {
      pending.resolve({ success: true });
    });
    expect(container.textContent).not.toContain("Loading notifications…");
    expect(container.textContent).toContain("No notifications");
    await unmount();
  });

  it("guards mark-all against duplicate clicks, with a 44px labelled target", async () => {
    mocks.unreadCount = 2;
    mocks.items = [{ id: "n1" }];
    mocks.refresh.mockResolvedValue({ success: true });
    const pending = deferred<{ success: true }>();
    mocks.markAllRead.mockReturnValue(pending.promise);

    const { container, unmount } = await mount();
    const button = container.querySelector<HTMLButtonElement>('button[aria-label*="Mark all 2"]');
    expect(button).not.toBeNull();
    expect(button!.className).toContain("min-h-11");
    expect(button!.getAttribute("aria-label")).toBe("Mark all 2 notifications as read");

    await act(async () => {
      button!.click();
      button!.click();
    });
    expect(mocks.markAllRead).toHaveBeenCalledTimes(1);
    expect(button!.disabled).toBe(true);

    await act(async () => {
      pending.resolve({ success: true });
    });
    await unmount();
  });

  it("surfaces a failed mark-all instead of silently dropping it", async () => {
    mocks.unreadCount = 1;
    mocks.items = [{ id: "n1" }];
    mocks.refresh.mockResolvedValue({ success: true });
    mocks.markAllRead.mockResolvedValue({
      success: false,
      error: { message: "Could not mark your notifications as read." },
    });

    const { container, unmount } = await mount();
    const button = container.querySelector<HTMLButtonElement>('button[aria-label*="Mark all 1"]');
    await act(async () => {
      button!.click();
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Could not mark your notifications as read.",
    );
    await unmount();
  });

  it("filters notifications to support rows when the Support tab is selected", async () => {
    mocks.items = [
      { id: "n1", category: "order", title: "Order delivered", read: false },
      { id: "n2", category: "support", title: "New support reply", read: false },
    ];
    mocks.unreadCount = 2;
    mocks.refresh.mockResolvedValue({ success: true });

    const { container, unmount } = await mount();
    expect(container.textContent).toContain("Order delivered");
    expect(container.textContent).toContain("New support reply");

    const supportTab = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent === "Support",
    );
    expect(supportTab).toBeDefined();
    await act(async () => {
      supportTab!.click();
    });

    expect(supportTab!.getAttribute("aria-pressed")).toBe("true");
    expect(container.textContent).toContain("New support reply");
    expect(container.textContent).not.toContain("Order delivered");
    await unmount();
  });
});
