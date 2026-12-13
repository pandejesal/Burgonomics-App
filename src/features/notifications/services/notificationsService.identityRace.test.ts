import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Residual races/dead routes beside the already-guarded `refresh()`:
 * 1. Repository mutations captured uid A but applied their local effect to
 *    uid B's tray after a mid-flight account switch (markAllRead would mark
 *    B's rows read permanently via the merge's monotonic read flag).
 * 2. `list()` copied a `deeplink` the server never writes, so inbox rows
 *    for orders/support were dead taps.
 * 3. Token unlink sent the unregister call under whatever uid was current,
 *    whose 200 "foreign" response was reported as a successful unlink.
 */
const h = vi.hoisted(() => ({
  uid: "A" as string | null,
  handler: null as ((uid: string | null) => void) | null,
  docs: [] as never[],
  commitCalled: false,
  commitPromise: Promise.resolve() as Promise<void>,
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

vi.mock("@/core/config/firebase", () => ({
  auth: {
    currentUser: {
      get uid() {
        return h.uid;
      },
      getIdToken: async () => "tok",
    },
    authStateReady: async () => {},
  },
  db: { __fake: true },
}));

vi.mock("firebase/firestore", () => ({
  collection: (...args: unknown[]) => ({ __collection: args }),
  doc: (...args: unknown[]) => ({ id: String(args[args.length - 1]), __doc: args }),
  query: (...args: unknown[]) => ({ __query: args }),
  orderBy: (...args: unknown[]) => ({ __orderBy: args }),
  limit: (...args: unknown[]) => ({ __limit: args }),
  getDocs: async () => ({ docs: h.docs }),
  deleteDoc: async () => undefined,
  updateDoc: async () => undefined,
  serverTimestamp: () => "SERVER_TS",
  arrayRemove: (v: unknown) => v,
  writeBatch: () => ({
    update: () => undefined,
    commit: () => {
      h.commitCalled = true;
      return h.commitPromise;
    },
  }),
}));

import { notificationsService } from "./notificationsService";
import { NotificationRepository } from "@/features/notifications/repositories/NotificationRepository";
import {
  useNotificationsStore,
  type AppNotification,
} from "@/features/notifications/state/notificationsStore";

function notif(id: string, read = false): AppNotification {
  return { id, category: "order", title: `t-${id}`, body: "b", createdAt: 100, read };
}

function switchTo(uid: string | null) {
  h.uid = uid;
  h.handler?.(uid);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  h.commitCalled = false;
  h.commitPromise = Promise.resolve();
  h.docs = [
    {
      id: "n1",
      ref: { id: "n1" },
      data: () => ({
        title: "Order update",
        message: "On its way",
        purpose: "orderUpdates",
        targetId: "ord_1",
        read: false,
        createdAt: 100,
      }),
    },
    {
      id: "n2",
      ref: { id: "n2" },
      data: () => ({
        title: "Ticket reply",
        message: "We replied",
        purpose: "supportReplies",
        targetId: "tick_1",
        read: false,
        createdAt: 90,
      }),
    },
  ] as never[];
  switchTo("A");
  useNotificationsStore.setState({ items: [], unreadCount: 0 });
});

describe("repository mutation identity guard", () => {
  it("does not apply A's markAllRead to B's tray after a mid-flight switch", async () => {
    let resolveCommit!: () => void;
    h.commitPromise = new Promise<void>((r) => (resolveCommit = r));

    const pending = new NotificationRepository().markAllRead();
    await vi.waitFor(() => expect(h.commitCalled).toBe(true));

    switchTo("B");
    useNotificationsStore.setState({ items: [notif("b1")], unreadCount: 1 });
    resolveCommit();

    const res = await pending;
    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error.code).toBe("AUTH_CHANGED");
    // B's row stays unread — no local read flag leaks across accounts.
    expect(useNotificationsStore.getState().items).toEqual([notif("b1")]);
    expect(useNotificationsStore.getState().unreadCount).toBe(1);
  });
});

describe("inbox deeplink derivation", () => {
  it("derives order/support deeplinks from purpose+targetId", async () => {
    const res = await notificationsService.list();
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data.find((n) => n.id === "n1")?.deeplink).toBe("/orders/ord_1/track");
    expect(res.data.find((n) => n.id === "n2")?.deeplink).toBe("/support?ticketId=tick_1");
  });
});

describe("device-token unlink identity guard", () => {
  it("refuses to unlink under a different uid's JWT without calling fetch", async () => {
    h.uid = "B";
    const fetchSpy = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal("fetch", fetchSpy);

    const outcome = await notificationsService.unlinkUserFromDeviceToken(
      "A",
      "token-1234567890",
    );

    expect(outcome).toBe("failed");
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
