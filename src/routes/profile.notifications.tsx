import * as React from "react";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { CheckCheck, BellOff } from "lucide-react";
import { ProtectedRoute } from "@/features/auth/components/ProtectedRoute";
import { AppShell } from "@/shared/layouts/AppShell";
import { EmptyState } from "@/shared/components/feedback/EmptyState";
import { NotificationRow } from "@/features/notifications/components/NotificationRow";
import {
  useNotificationsStore,
  type NotificationCategory,
} from "@/features/notifications/state/notificationsStore";
import { notificationRepository } from "@/features/notifications/repositories/NotificationRepository";
import {
  parseNotificationRefSearch,
  parseStoredNotificationTarget,
} from "@/features/notifications/utils/notificationRouting";
import { resolveNotificationRefNavigation } from "@/features/notifications/services/notificationInbox";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/profile/notifications")({
  head: () => ({
    meta: [
      { title: "Notifications — Burgonomics" },
      { name: "description", content: "Offers, order updates and announcements." },
    ],
  }),
  // Preserved through the signed-out redirect: `?ref=` is validated here and
  // resolved only after ProtectedRoute admits an authenticated session.
  validateSearch: parseNotificationRefSearch,
  component: Page,
});

function Page() {
  return (
    <ProtectedRoute>
      <Body />
    </ProtectedRoute>
  );
}

type Filter = "all" | NotificationCategory;

const TABS: Array<{ id: Filter; label: string }> = [
  { id: "all", label: "All" },
  { id: "order", label: "Orders" },
  { id: "support", label: "Support" },
  { id: "offer", label: "Offers" },
  { id: "general", label: "Announcements" },
];

function Body() {
  const navigate = useNavigate();
  const search = Route.useSearch();
  const ref = search.ref;
  const items = useNotificationsStore((s) => s.items);
  const unread = useNotificationsStore((s) => s.unreadCount);
  const [filter, setFilter] = React.useState<Filter>("all");
  const [loadError, setLoadError] = React.useState<string | null>(null);
  // Starts true: the mount effect always loads the inbox, so an empty tray
  // before that resolves means "not loaded yet", never "no notifications".
  const [isRefreshing, setIsRefreshing] = React.useState(true);
  const [isMarkingAllRead, setIsMarkingAllRead] = React.useState(false);
  const markingAllReadRef = React.useRef(false);
  const resolvedRef = React.useRef<string | null>(null);

  // Load the persisted Firestore inbox on mount. `refresh()` hydrates the
  // store only on success, so a failed read leaves local notifications
  // untouched — we surface the failure instead of rendering them as gone.
  const loadNotifications = React.useCallback(async () => {
    setIsRefreshing(true);
    try {
      const res = await notificationRepository.refresh();
      setLoadError(res.success ? null : res.error.message);
    } catch {
      setLoadError("Could not load your notifications.");
    } finally {
      setIsRefreshing(false);
    }
  }, []);

  React.useEffect(() => {
    void loadNotifications();
  }, [loadNotifications]);

  // Background tap contract (§11): the SW opens `?ref=<inbox doc id>`; the
  // app resolves the document AFTER auth. A missing/denied ref leaves the
  // customer on this screen — it never navigates to `/`.
  React.useEffect(() => {
    if (!ref || resolvedRef.current === ref) return;
    resolvedRef.current = ref;
    let cancelled = false;
    void resolveNotificationRefNavigation(ref).then((target) => {
      if (cancelled) return;
      // Replace the redirecting `?ref=` entry so Back does not return here and
      // immediately redirect again.
      if (target.to === "/support") {
        void navigate({ to: "/support", search: target.search, replace: true });
      } else if (target.to === "/orders/$orderId/track") {
        void navigate({
          to: "/orders/$orderId/track",
          params: target.params,
          replace: true,
        });
      }
      // The centre fallback leaves the customer on this screen.
    });
    return () => {
      cancelled = true;
    };
  }, [ref, navigate]);

  const handleMarkAllRead = React.useCallback(async () => {
    if (markingAllReadRef.current) return;
    markingAllReadRef.current = true;
    setIsMarkingAllRead(true);
    try {
      const res = await notificationRepository.markAllRead();
      if (!res.success) setLoadError(res.error.message);
    } catch {
      setLoadError("Could not mark your notifications as read.");
    } finally {
      markingAllReadRef.current = false;
      setIsMarkingAllRead(false);
    }
  }, []);

  const visible = React.useMemo(
    () => (filter === "all" ? items : items.filter((n) => n.category === filter)),
    [items, filter],
  );

  return (
    <AppShell
      title="Notifications"
      backTo="/profile"
      showTabs
      showTopBar
      rightSlot={
        unread > 0 ? (
          <button
            type="button"
            disabled={isMarkingAllRead}
            aria-busy={isMarkingAllRead}
            aria-label={`Mark all ${unread} notifications as read`}
            onClick={() => void handleMarkAllRead()}
            className="inline-flex min-h-11 items-center gap-1 px-2 type-label-large text-primary disabled:opacity-60"
          >
            <CheckCheck className="h-4 w-4" aria-hidden />
            Mark all
          </button>
        ) : null
      }
    >
      <div className="mx-auto max-w-[520px] space-y-3 px-4 py-4">
        <div
          role="group"
          aria-label="Notification categories"
          className="flex gap-2 overflow-x-auto"
        >
          {TABS.map((t) => {
            const active = filter === t.id;
            return (
              <button
                key={t.id}
                type="button"
                aria-pressed={active}
                onClick={() => setFilter(t.id)}
                className={cn(
                  "min-h-11 whitespace-nowrap rounded-full px-3 py-1.5 type-label-large transition-colors",
                  active
                    ? "bg-primary text-primary-foreground"
                    : "border border-divider bg-surface text-text-secondary hover:text-primary",
                )}
              >
                {t.label}
              </button>
            );
          })}
        </div>

        {loadError && (
          <div
            role="alert"
            className="rounded-2xl border border-error/30 bg-error/10 px-4 py-3 text-text-primary"
          >
            <p className="type-label-large">{loadError}</p>
            {items.length > 0 && (
              <p className="mt-1 type-body-medium text-text-secondary">
                You're seeing notifications saved on this device.
              </p>
            )}
            <button
              type="button"
              disabled={isRefreshing}
              onClick={() => void loadNotifications()}
              className="mt-2 inline-flex min-h-11 items-center rounded-full bg-primary px-4 type-label-large text-primary-foreground disabled:opacity-60"
            >
              Try again
            </button>
          </div>
        )}

        {visible.length === 0 && isRefreshing && !loadError ? (
          <p role="status" className="px-4 py-8 text-center type-body-medium text-text-secondary">
            Loading notifications…
          </p>
        ) : visible.length === 0 && !loadError ? (
          <EmptyState
            icon={<BellOff className="h-8 w-8" aria-hidden />}
            title="No notifications"
            description={
              items.length === 0
                ? "Offers, order updates and Burgonomics announcements will appear here."
                : "No notifications match this filter yet."
            }
          />
        ) : visible.length === 0 ? null : (
          <ul className="space-y-2">
            {visible.map((n) => (
              <li key={n.id}>
                <NotificationRow
                  notification={n}
                  onRead={() => {
                    if (!n.read) void notificationRepository.markRead(n.id);
                    const target = n.deeplink ? parseStoredNotificationTarget(n.deeplink) : null;
                    if (!target) return;
                    if (target.to === "/support") {
                      void navigate({ to: "/support", search: target.search });
                    } else if (target.to === "/orders/$orderId/track") {
                      void navigate({ to: "/orders/$orderId/track", params: target.params });
                    } else {
                      void navigate({ to: target.to });
                    }
                  }}
                  onRemove={() => void notificationRepository.remove(n.id)}
                />
              </li>
            ))}
          </ul>
        )}
      </div>
    </AppShell>
  );
}
