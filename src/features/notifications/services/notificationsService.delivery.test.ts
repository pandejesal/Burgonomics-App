import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * C11 (session 20261129, customer-logic verification): the notification tray
 * must tell the truth.
 *
 * `notificationsService.list()` answered `ok([])` after a 120 ms delay - the
 * tray was always empty even when the server had written inbox documents to
 * `users/{uid}/notifications` - and `remove(id)` answered `ok({id})` after 80 ms
 * without deleting anything. The UI therefore said "notification deleted" and
 * "no notifications" while the documents stayed. `markRead`/`markAllRead` in the
 * same file already talk to Firestore directly, and `firestore.rules` lets the
 * owner read and delete their own inbox, so the real implementation is the
 * smaller change, not the stub.
 */

const UID = "uid_notif_1";

const docs = [
  {
    id: "notif_2",
    data: () => ({
      title: "Order out for delivery",
      message: "Your rider is on the way",
      purpose: "orderUpdates",
      type: "order",
      targetId: "ord_9",
      read: false,
      createdAt: { toMillis: () => 1_700_000_000_000 },
    }),
  },
  {
    id: "notif_1",
    data: () => ({
      title: "20% off",
      message: "Tonight only",
      purpose: "offers",
      read: true,
      createdAt: { toMillis: () => 1_600_000_000_000 },
    }),
  },
];

const h = vi.hoisted(() => {
  const state = {
    deleteCalls: [] as string[],
    failDelete: false,
    failList: false,
    collectionPaths: [] as string[],
    queryArgs: [] as unknown[],
  };
  return { state };
});

vi.mock("@/core/config/firebase", () => ({
  auth: { currentUser: { uid: "uid_notif_1", getIdToken: async () => "token" } },
  db: { __fake: true },
}));

vi.mock("firebase/firestore", () => {
  const collection = (...args: unknown[]) => {
    h.state.collectionPaths.push(args.slice(1).join("/"));
    return { __collection: args };
  };
  const doc = (...args: unknown[]) => ({ id: String(args[args.length - 1]), __doc: args });
  const query = (...args: unknown[]) => {
    h.state.queryArgs.push(args);
    return { __query: args };
  };
  const orderBy = (...args: unknown[]) => ({ __orderBy: args });
  const limit = (...args: unknown[]) => ({ __limit: args });
  const getDocs = async () => {
    if (h.state.failList) throw new Error("permission-denied");
    return { docs };
  };
  const deleteDoc = async (ref: any) => {
    if (h.state.failDelete) throw new Error("permission-denied");
    h.state.deleteCalls.push(ref.id);
  };
  const updateDoc = async () => undefined;
  const writeBatch = () => ({ update: () => undefined, commit: async () => undefined });
  const serverTimestamp = () => "SERVER_TS";
  return {
    collection,
    doc,
    query,
    orderBy,
    limit,
    getDocs,
    deleteDoc,
    updateDoc,
    writeBatch,
    serverTimestamp,
  };
});

import { notificationsService } from "./notificationsService";

beforeEach(() => {
  h.state.deleteCalls = [];
  h.state.failDelete = false;
  h.state.failList = false;
  h.state.collectionPaths = [];
  h.state.queryArgs = [];
});

describe("the notification tray reads and deletes real inbox documents (C11)", () => {
  it("lists the signed-in user's Firestore inbox, newest first", async () => {
    const res = await notificationsService.list();

    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data).toEqual([
      {
        id: "notif_2",
        category: "order",
        title: "Order out for delivery",
        body: "Your rider is on the way",
        createdAt: 1_700_000_000_000,
        read: false,
        // Derived from the doc's purpose+targetId (server never writes one).
        deeplink: "/orders/ord_9/track",
      },
      {
        id: "notif_1",
        category: "offer",
        title: "20% off",
        body: "Tonight only",
        createdAt: 1_600_000_000_000,
        read: true,
      },
    ]);
    // It really queried the owner's subcollection, ordered and bounded.
    expect(h.state.collectionPaths).toContain("users/uid_notif_1/notifications");
    expect(h.state.queryArgs.length).toBeGreaterThan(0);
  });

  it("reports a read failure instead of pretending the tray is empty", async () => {
    h.state.failList = true;
    const res = await notificationsService.list();
    expect(res.success).toBe(false);
  });

  it("deletes the document it says it deleted", async () => {
    const res = await notificationsService.remove("notif_2");
    expect(res.success).toBe(true);
    expect(h.state.deleteCalls).toEqual(["notif_2"]);
  });

  it("reports a failed delete instead of confirming it", async () => {
    h.state.failDelete = true;
    const res = await notificationsService.remove("notif_2");
    expect(res.success).toBe(false);
  });
});
