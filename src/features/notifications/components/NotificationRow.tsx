import { Bell, Gift, Package, Megaphone, LifeBuoy, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Text } from "@/shared/components/common/Text";
import { formatDistanceToNow } from "@/features/notifications/utils/formatDate";
import type {
  AppNotification,
  NotificationCategory,
} from "@/features/notifications/state/notificationsStore";

const iconFor: Record<NotificationCategory, typeof Bell> = {
  offer: Gift,
  order: Package,
  general: Megaphone,
  support: LifeBuoy,
};

interface Props {
  notification: AppNotification;
  onRead?: () => void;
  onRemove?: () => void;
}

export function NotificationRow({ notification, onRead, onRemove }: Props) {
  const Icon = iconFor[notification.category] ?? Bell;
  return (
    <article
      className={cn(
        "group flex gap-3 rounded-[var(--radius-large)] border bg-surface p-3 transition-colors",
        notification.read ? "border-divider" : "border-primary/30 bg-primary/[0.03]",
      )}
    >
      {/* The whole message is the action, implemented as a real button so
          keyboard and screen-reader users can open it. The delete control is a
          sibling, never nested inside it. */}
      <button
        type="button"
        onClick={onRead}
        className="flex min-w-0 flex-1 cursor-pointer items-start gap-3 text-left"
      >
        <span
          aria-hidden
          className={cn(
            "grid h-10 w-10 flex-none place-items-center rounded-full",
            notification.read
              ? "bg-bg-secondary text-text-secondary"
              : "bg-primary/10 text-primary",
          )}
        >
          <Icon className="h-5 w-5" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-start gap-2">
            <Text as="span" variant="titleMedium" className="flex-1 truncate">
              {notification.title}
            </Text>
            {!notification.read && (
              <>
                <span aria-hidden className="mt-1.5 h-2 w-2 flex-none rounded-full bg-primary" />
                <span className="sr-only">Unread</span>
              </>
            )}
          </span>
          <Text as="span" variant="bodyMedium" tone="secondary" className="line-clamp-2">
            {notification.body}
          </Text>
          <Text as="span" variant="caption" tone="secondary" className="mt-1 block">
            {formatDistanceToNow(notification.createdAt)}
          </Text>
        </span>
      </button>
      {onRemove && (
        <button
          type="button"
          aria-label={`Delete notification: ${notification.title || "notification"}`}
          onClick={(e) => {
            e.stopPropagation();
            onRemove();
          }}
          className="grid h-11 w-11 flex-none place-items-center rounded-full text-text-secondary transition-colors hover:bg-error/10 hover:text-error"
        >
          <X className="h-4 w-4" aria-hidden />
        </button>
      )}
    </article>
  );
}
