/**
 * NotificationRepository — UI-facing surface for the notification
 * center. State lives in `useNotificationsStore`; persistence resolves
 * through `notificationsService` with a runtime guard:
 *
 * Current contract:
 *   markRead()/markAllRead() forward to `notificationsService` (HTTP first,
 *     direct `users/{uid}/notifications` fallback). A failure is returned as a
 *     failure — never reported as a successful local badge clear; the UI keeps
 *     the row(s) unread so a retry is honest.
 *   list()/remove()/registerDeviceToken() are owned by their own paths.
 *   The store merge is identity-fenced: a stale account's response is dropped.
 *
 * Native/Web app-badge clearing is best-effort and guarded — a missing
 * Badging API degrades silently, never throws into the read path.
 */
import type { ApiResult } from "@/core/network/http";
import { fail, ok } from "@/core/network/http";
import { notificationsService } from "@/features/notifications/services/notificationsService";
import {
  captureNotificationsIdentity,
  isNotificationsIdentityCurrent,
  useNotificationsStore,
  type AppNotification,
} from "@/features/notifications/state/notificationsStore";

/**
 * Same identity guard as `refresh()`, for the mutating calls: the service
 * captures uid A at call time and its write may succeed for A, but if the
 * account switched to B while it was in flight, applying the local mutation
 * here would corrupt B's tray — `markAllRead` would mark B's rows read and
 * the merge's monotonic read-flag would then keep them read forever. The
 * server write for A already landed either way; dropping the local apply
 * (and reporting AUTH_CHANGED) is the only correct outcome under B.
 */
async function runForCurrentIdentity<T>(
  op: () => Promise<ApiResult<T>>,
): Promise<ApiResult<T>> {
  const identity = captureNotificationsIdentity();
  const res = await op();
  if (!res.success) return res;
  if (!isNotificationsIdentityCurrent(identity)) {
    return fail(
      "AUTH_CHANGED",
      "Your session changed before your notifications could update. Reopen notifications after signing in.",
      false,
    );
  }
  return res;
}

export class NotificationRepository {
  readonly name = "NotificationRepository";

  list(): AppNotification[] {
    return useNotificationsStore.getState().items;
  }

  unreadCount(): number {
    return useNotificationsStore.getState().unreadCount;
  }

  async refresh(): Promise<ApiResult<AppNotification[]>> {
    // Tag the read with the identity that asked for it. If the account
    // switches while the network read is in flight, the response belongs
    // to the old account and must be dropped — hydrating it would persist
    // user A's notifications under user B's scoped storage key.
    const identity = captureNotificationsIdentity();
    const res = await notificationsService.list();
    if (!res.success) return res;
    if (!isNotificationsIdentityCurrent(identity)) {
      return fail(
        "AUTH_CHANGED",
        "Your session changed before your notifications could load. Reopen notifications after signing in.",
        false,
      );
    }
    useNotificationsStore.getState().hydrate(res.data, identity);
    return res;
  }

  async markRead(id: string): Promise<ApiResult<void>> {
    const res = await runForCurrentIdentity(() => notificationsService.markRead(id));
    if (!res.success) return res;
    useNotificationsStore.getState().markRead(id);
    clearAppBadgeIfEmpty();
    return ok(undefined);
  }

  async markAllRead(): Promise<ApiResult<void>> {
    const res = await runForCurrentIdentity(() => notificationsService.markAllRead());
    if (!res.success) return res;
    useNotificationsStore.getState().markAllRead();
    clearAppBadgeIfEmpty();
    return ok(undefined);
  }

  async remove(id: string): Promise<ApiResult<void>> {
    const res = await runForCurrentIdentity(() => notificationsService.remove(id));
    if (!res.success) return res;
    useNotificationsStore.getState().remove(id);
    return ok(undefined);
  }

  push(n: AppNotification) {
    useNotificationsStore.getState().push(n);
  }

  registerDeviceToken(token: string) {
    return notificationsService.registerDeviceToken(token);
  }

  clear() {
    useNotificationsStore.getState().clear();
  }
}

/**
 * Best-effort app-badge clear once the tray is empty. The Badging API
 * exists only on some browsers — absence degrades silently.
 */
function clearAppBadgeIfEmpty() {
  try {
    if (useNotificationsStore.getState().unreadCount !== 0) return;
    const nav = typeof navigator !== "undefined" ? (navigator as any) : null;
    if (nav && typeof nav.clearAppBadge === "function") {
      void nav.clearAppBadge().catch(() => {});
    }
  } catch {
    // Badge clearing must never break the read path.
  }
}

export const notificationRepository = new NotificationRepository();
