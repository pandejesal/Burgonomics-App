import { create } from "zustand";
import { persist, createJSONStorage } from "zustand/middleware";
import {
  scopedNamespacedStorage,
  browserOrMemoryStorage,
  currentScopedUid,
  onAuthUidChange,
  readScopedPersisted,
} from "@/features/auth/utils/scopedPersistence";

export type NotificationCategory = "offer" | "order" | "general" | "support";

/**
 * Normalizes both the canonical purpose (`supportReplies`, `orderUpdates`, …)
 * and the legacy category names into the tray's four buckets.
 */
export function normalizeNotificationCategory(value: unknown): NotificationCategory {
  switch (value) {
    case "support":
    case "supportReplies":
      return "support";
    case "order":
    case "orderUpdates":
      return "order";
    case "offer":
    case "offers":
      return "offer";
    case "general":
    case "announcements":
      return "general";
    default:
      return "general";
  }
}

export interface AppNotification {
  id: string;
  category: NotificationCategory;
  title: string;
  body: string;
  createdAt: number;
  read: boolean;
  /** Optional deep-link into the app (e.g. `/orders/$id`). */
  deeplink?: string;
  /** Repo-driven CTA label (e.g. "View order"). */
  ctaLabel?: string;
}

/**
 * Identity tag for an in-flight read. `epoch` bumps on every actual uid
 * change (see the `onAuthUidChange` handler below), so a response captured
 * under A is stale even after an A→B→A round trip returns to the same uid.
 */
export interface NotificationsIdentityTag {
  uid: string | null;
  epoch: number;
}

let identityEpoch = 0;
/** Last uid seen via `onAuthUidChange`; undefined until the first emit. */
let identityUid: string | null | undefined = undefined;

export function captureNotificationsIdentity(): NotificationsIdentityTag {
  return { uid: currentScopedUid(), epoch: identityEpoch };
}

export function isNotificationsIdentityCurrent(tag: NotificationsIdentityTag): boolean {
  return tag.epoch === identityEpoch && tag.uid === currentScopedUid();
}

/**
 * Merge a remote snapshot into the local tray by id: remote rows win on
 * content, a local `read` flag is never lost to a stale remote `false`,
 * and local-only rows (e.g. a foreground push not yet in the inbox) are
 * preserved. Newest first, capped at the tray size `push` enforces.
 */
export function mergeNotifications(
  local: readonly AppNotification[],
  remote: readonly AppNotification[],
): AppNotification[] {
  const localById = new Map(local.map((n) => [n.id, n]));
  const remoteIds = new Set<string>();
  const merged: AppNotification[] = [];
  for (const item of remote) {
    if (remoteIds.has(item.id)) continue;
    remoteIds.add(item.id);
    const localRow = localById.get(item.id);
    merged.push(localRow ? { ...item, read: item.read || localRow.read } : item);
  }
  for (const item of local) {
    if (!remoteIds.has(item.id)) merged.push(item);
  }
  merged.sort((a, b) => b.createdAt - a.createdAt);
  return merged.slice(0, 50);
}

interface NotificationsState {
  items: AppNotification[];
  unreadCount: number;

  hydrate: (items: AppNotification[], identity?: NotificationsIdentityTag) => void;
  push: (n: AppNotification) => void;
  markRead: (id: string) => void;
  markAllRead: () => void;
  remove: (id: string) => void;
  clear: () => void;
}

const recount = (items: AppNotification[]) => items.reduce((n, i) => n + (i.read ? 0 : 1), 0);

export const useNotificationsStore = create<NotificationsState>()(
  persist(
    (set) => ({
      items: [],
      unreadCount: 0,

      hydrate: (items, identity) =>
        set((s) => {
          // A snapshot tagged for a previous identity must never land in
          // the current uid's (persisted) tray.
          if (identity && !isNotificationsIdentityCurrent(identity)) return s;
          const merged = mergeNotifications(s.items, items);
          return { items: merged, unreadCount: recount(merged) };
        }),
      push: (n) =>
        set((s) => {
          // Dedupe by id (double-registered foreground handlers used to
          // inflate unreadCount) and cap the tray at 50.
          const items = [n, ...s.items.filter((i) => i.id !== n.id)].slice(0, 50);
          return { items, unreadCount: recount(items) };
        }),
      markRead: (id) =>
        set((s) => {
          const items = s.items.map((n) => (n.id === id ? { ...n, read: true } : n));
          return { items, unreadCount: recount(items) };
        }),
      markAllRead: () =>
        set((s) => ({
          items: s.items.map((n) => ({ ...n, read: true })),
          unreadCount: 0,
        })),
      remove: (id) =>
        set((s) => {
          const items = s.items.filter((n) => n.id !== id);
          return { items, unreadCount: recount(items) };
        }),
      clear: () => set({ items: [], unreadCount: 0 }),
    }),
    {
      name: "burg.notifications",
      version: 1,
      storage: createJSONStorage(() => scopedNamespacedStorage(browserOrMemoryStorage())),
      skipHydration: true,
      partialize: (s) => ({ items: s.items, unreadCount: s.unreadCount }),
    },
  ),
);

// Loop 36/120 (finding 6): the tray is per-user. On identity change the
// in-memory list resets and rehydrates from the new scope — signed-in user
// B must never see user A's notifications on a shared device. STRICT
// scoping: the legacy key may hold another account's rows, so no fallback.
interface ScopedNotifications {
  items: AppNotification[];
  unreadCount: number;
}

const NOTIFICATIONS_EMPTY: ScopedNotifications = { items: [], unreadCount: 0 };

function readNotificationsScope(uid: string | null): ScopedNotifications {
  return readScopedPersisted<ScopedNotifications>(
    "burg.notifications",
    uid,
    (state) => {
      const items = Array.isArray(state.items) ? (state.items as AppNotification[]) : [];
      return { items, unreadCount: recount(items) };
    },
    NOTIFICATIONS_EMPTY,
  );
}

onAuthUidChange((uid) => {
  // Bump the epoch on an actual change only: the first emit (lazy-chunk /
  // boot registration) merely establishes the baseline a capture may
  // already hold, while A→B (and B→A) must invalidate in-flight reads.
  if (identityUid !== undefined && uid !== identityUid) identityEpoch += 1;
  identityUid = uid;
  useNotificationsStore.setState(readNotificationsScope(uid));
});
