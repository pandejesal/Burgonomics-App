import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * P1 privacy: `refresh()` awaits a network read, then hydrates the CURRENT
 * uid-scoped store. Without an identity tag, an account switch mid-flight
 * persisted user A's notifications under user B. The read must be tagged
 * with uid+epoch and dropped when stale; a current read merges by id,
 * preserving local-only rows and local read flags.
 */
const h = vi.hoisted(() => ({
  uid: "A" as string | null,
  handler: null as ((uid: string | null) => void) | null,
  list: vi.fn(),
}));

vi.mock("@/features/auth/utils/scopedPersistence", () => {
  const memoryStorage = () => {
    const map = new Map<string, string>();
    return {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, v),
      removeItem: (k: string) => void map.delete(k),
      clear: () => map.clear(),
      get length() {
        return map.size;
      },
      key: (i: number) => [...map.keys()][i] ?? null,
    };
  };
  return {
    currentScopedUid: () => h.uid,
    onAuthUidChange: (fn: (uid: string | null) => void) => {
      h.handler = fn;
      return () => {};
    },
    scopedNamespacedStorage: () => memoryStorage(),
    browserOrMemoryStorage: () => memoryStorage(),
    readScopedPersisted: (
      _key: string,
      _uid: string | null,
      _parse: unknown,
      empty: unknown,
    ) => empty,
  };
});

vi.mock("@/features/notifications/services/notificationsService", () => ({
  notificationsService: { list: h.list },
}));

import { ok } from "@/core/network/http";
import { NotificationRepository } from "./NotificationRepository";
import {
  useNotificationsStore,
  type AppNotification,
} from "@/features/notifications/state/notificationsStore";

function notif(id: string, createdAt: number, read = false): AppNotification {
  return { id, category: "order", title: `t-${id}`, body: "b", createdAt, read };
}

/** Simulate an auth switch: current uid flips, then listeners fire (epoch bump + scope reset). */
function switchTo(uid: string | null) {
  h.uid = uid;
  h.handler?.(uid);
}

beforeEach(() => {
  vi.clearAllMocks();
  switchTo("A");
  useNotificationsStore.setState({ items: [], unreadCount: 0 });
});

describe("NotificationRepository.refresh identity guard", () => {
  it("drops A's in-flight response after an A→B switch instead of persisting it under B", async () => {
    let resolveList!: (v: unknown) => void;
    h.list.mockImplementation(() => new Promise((r) => (resolveList = r)));
    useNotificationsStore.getState().push(notif("a1", 100));

    const pending = new NotificationRepository().refresh();
    switchTo("B"); // store resets to B's (empty) scope
    resolveList(ok([notif("a1", 100), notif("a2", 200)]));
    const res = await pending;

    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error.code).toBe("AUTH_CHANGED");
    // Nothing of A's leaked into B's tray.
    expect(useNotificationsStore.getState().items).toEqual([]);
    expect(useNotificationsStore.getState().unreadCount).toBe(0);
  });

  it("drops the response even after an A→B→A round trip (epoch, not just uid)", async () => {
    let resolveList!: (v: unknown) => void;
    h.list.mockImplementation(() => new Promise((r) => (resolveList = r)));

    const pending = new NotificationRepository().refresh();
    switchTo("B");
    switchTo("A");
    resolveList(ok([notif("a1", 100)]));
    const res = await pending;

    expect(res.success).toBe(false);
    expect(useNotificationsStore.getState().items).toEqual([]);
  });

  it("merges a current response by id, preserving local-only rows and read flags", async () => {
    useNotificationsStore.setState({
      items: [notif("local-only", 300), { ...notif("shared", 200), read: true }],
      unreadCount: 1,
    });
    h.list.mockResolvedValue(
      ok([{ ...notif("shared", 200), title: "remote title" }, notif("remote-new", 100)]),
    );

    const res = await new NotificationRepository().refresh();

    expect(res.success).toBe(true);
    const items = useNotificationsStore.getState().items;
    expect(items.map((n) => n.id)).toEqual(["local-only", "shared", "remote-new"]);
    const shared = items.find((n) => n.id === "shared");
    expect(shared?.read).toBe(true); // local read flag not resurrected to unread
    expect(shared?.title).toBe("remote title"); // remote content still wins
    expect(useNotificationsStore.getState().unreadCount).toBe(2);
  });
});
