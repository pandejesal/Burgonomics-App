/**
 * Direct ownership-gate tests for `resolvePushDisplay` (the pure decision
 * behind foreground toasts and tray-tap navigation):
 *  - a payload addressed to another uid is dropped before any UI,
 *  - an account-purpose payload with no ownership claim is dropped,
 *  - a `ref` that cannot be resolved signed-out is dropped,
 *  - a `ref` resolves through the owner's inbox doc to the real target.
 *
 * `notificationRouting` is deliberately NOT mocked here: the gate is only
 * meaningful against the real payload parser/router.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const inbox = vi.hoisted(() => ({
  currentAuthUid: vi.fn(async (): Promise<string | null> => null),
  readInboxNotification: vi.fn(async (): Promise<unknown> => null),
}));

vi.mock("./platform", () => ({
  isNative: () => false,
  getPlatform: () => "web",
}));

vi.mock("@/core/logging/logger", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("@/core/config/env", () => ({
  appConfig: { push: { enabled: true } },
}));

vi.mock("@/shared/components/feedback/AppToaster", () => ({ toast: vi.fn() }));

vi.mock("@/features/auth/utils/routeUtils", () => ({
  sanitizeRedirectUrl: (url: string) => url,
}));

vi.mock("@/features/notifications/state/notificationsStore", () => ({
  normalizeNotificationCategory: (value: unknown) => {
    if (value === "orderUpdates" || value === "order") return "order";
    if (value === "supportReplies" || value === "support") return "support";
    if (value === "offers" || value === "offer") return "offer";
    return "general";
  },
  useNotificationsStore: { getState: () => ({ push: vi.fn() }) },
}));

vi.mock("@/features/notifications/services/notificationsService", () => ({
  notificationsService: { registerDeviceToken: vi.fn(async () => ({ success: true })) },
}));

vi.mock("@/features/notifications/services/notificationInbox", () => ({
  currentAuthUid: inbox.currentAuthUid,
  readInboxNotification: inbox.readInboxNotification,
}));

vi.mock("@/features/notifications/services/pendingUnlink", () => ({
  reconcilePendingUnlinkOnRegistration: vi.fn(async () => "none"),
}));

vi.mock("@/core/storage/secureStorage", () => ({
  SECURE_KEYS: {
    DEVICE_TOKEN: "notifications.deviceToken",
    PENDING_UNLINK_TOKEN: "notifications.pendingUnlinkToken",
  },
  secureStorage: {
    get: vi.fn(async () => null),
    set: vi.fn(async () => undefined),
    remove: vi.fn(async () => undefined),
  },
}));

vi.mock("./androidBackButton", () => ({ navigateToAppPath: vi.fn() }));

import { resolvePushDisplay } from "./pushNotifications";

beforeEach(() => {
  inbox.currentAuthUid.mockReset();
  inbox.readInboxNotification.mockReset();
  inbox.readInboxNotification.mockResolvedValue(null);
});

describe("resolvePushDisplay ownership gate", () => {
  it("drops a payload addressed to a different recipientUid", async () => {
    inbox.currentAuthUid.mockResolvedValue("user_a");
    const display = await resolvePushDisplay({
      purpose: "offers",
      recipientUid: "user_b",
      ref: "notif_1",
    });
    expect(display).toBeNull();
    expect(inbox.readInboxNotification).not.toHaveBeenCalled();
  });

  it("drops an unclaimed account-purpose payload even when signed in", async () => {
    inbox.currentAuthUid.mockResolvedValue("user_a");
    await expect(resolvePushDisplay({ purpose: "orderUpdates" })).resolves.toBeNull();
    await expect(resolvePushDisplay({ purpose: "supportReplies" })).resolves.toBeNull();
  });

  it("drops a ref payload while signed out (cannot resolve ownership)", async () => {
    inbox.currentAuthUid.mockResolvedValue(null);
    const display = await resolvePushDisplay({ purpose: "offers", ref: "notif_1" });
    expect(display).toBeNull();
    expect(inbox.readInboxNotification).not.toHaveBeenCalled();
  });

  it("drops a foreign-recipient payload while signed out", async () => {
    inbox.currentAuthUid.mockResolvedValue(null);
    await expect(
      resolvePushDisplay({ recipientUid: "user_a", purpose: "orderUpdates", ref: "notif_1" }),
    ).resolves.toBeNull();
  });

  it("resolves a ref through the owner's inbox doc to the order target", async () => {
    inbox.currentAuthUid.mockResolvedValue("user_a");
    inbox.readInboxNotification.mockResolvedValue({
      id: "notif_1",
      purpose: "orderUpdates",
      targetId: "order_123",
      read: false,
    });
    const display = await resolvePushDisplay({
      purpose: "orderUpdates",
      recipientUid: "user_a",
      ref: "notif_1",
    });
    expect(display).not.toBeNull();
    expect(display?.target).toBe("/orders/order_123/track");
    expect(display?.id).toBe("notif_1");
    expect(inbox.readInboxNotification).toHaveBeenCalledWith("user_a", "notif_1");
  });

  it("resolves a support ref to the ticket target and a missing doc to the centre", async () => {
    inbox.currentAuthUid.mockResolvedValue("user_a");
    inbox.readInboxNotification.mockResolvedValue({
      id: "notif_2",
      purpose: "supportReplies",
      targetId: "tkt_9",
      read: false,
    });
    const support = await resolvePushDisplay({
      purpose: "supportReplies",
      recipientUid: "user_a",
      ref: "notif_2",
    });
    expect(support?.target).toBe("/support?ticketId=tkt_9");

    inbox.readInboxNotification.mockResolvedValue(null);
    const missing = await resolvePushDisplay({
      purpose: "orderUpdates",
      recipientUid: "user_a",
      ref: "notif_gone",
    });
    expect(missing?.target).toBe("/profile/notifications");
  });

  it("keeps public broadcasts public (offers announced signed-out still resolves)", async () => {
    inbox.currentAuthUid.mockResolvedValue(null);
    const display = await resolvePushDisplay({ purpose: "offers" });
    expect(display?.target).toBe("/offers");
  });

  it("rejects hostile ref/recipient shapes at parse time (no inbox read)", async () => {
    inbox.currentAuthUid.mockResolvedValue("user_a");
    // A ref outside the id alphabet parses to null, so it can never become
    // an inbox lookup for `../../users/other/notifications/...` documents.
    const display = await resolvePushDisplay({
      purpose: "offers",
      ref: "../../users/user_b/notifications/notif_1",
    });
    expect(display?.target).toBe("/offers");
    expect(inbox.readInboxNotification).not.toHaveBeenCalled();
  });
});
