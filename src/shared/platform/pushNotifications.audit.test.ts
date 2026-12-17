/** @vitest-environment jsdom */
/**
 * Mobile-audit push fixes:
 *  - The native init guard latched `initialized = true` BEFORE attaching
 *    listeners, so one failed attempt (missing plugin, permission probe
 *    throw) disabled push for the whole session. It must latch only after
 *    the listeners attach and reset on failure so a retry can succeed.
 *  - The FCM token was cached in plaintext localStorage
 *    (`burg.device_token`). It now goes through secureStorage, and a
 *    legacy plaintext row is migrated + scrubbed on first read.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const sdk = vi.hoisted(() => ({
  addListener: vi.fn(),
  checkPermissions: vi.fn(),
  register: vi.fn(),
  createChannel: vi.fn(),
  secureSet: vi.fn(),
  secureRemove: vi.fn(),
  secureGet: vi.fn(),
}));

vi.mock("./platform", () => ({
  isNative: () => true,
  getPlatform: () => "android",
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
  normalizeNotificationCategory: () => "general",
  useNotificationsStore: { getState: () => ({ push: vi.fn() }) },
}));

vi.mock("@/features/notifications/services/notificationsService", () => ({
  notificationsService: { registerDeviceToken: vi.fn(async () => ({ success: true })) },
}));

vi.mock("@/features/notifications/services/notificationInbox", () => ({
  readInboxNotification: vi.fn(async () => null),
  currentAuthUid: vi.fn(async () => null),
}));

vi.mock("@/features/notifications/services/pendingUnlink", () => ({
  reconcilePendingUnlinkOnRegistration: vi.fn(async () => "none"),
}));

vi.mock("@/features/notifications/utils/notificationRouting", () => ({
  NOTIFICATION_CENTRE_PATH: "/notifications",
  parsePushPayload: vi.fn(() => ({
    purpose: null,
    category: null,
    recipientUid: null,
    ref: null,
    rawCategory: null,
  })),
  resolveInboxTarget: vi.fn(() => "/notifications"),
  resolvePublicTarget: vi.fn(() => "/notifications"),
}));

vi.mock("@/core/storage/secureStorage", () => ({
  SECURE_KEYS: {
    DEVICE_TOKEN: "notifications.deviceToken",
    PENDING_UNLINK_TOKEN: "notifications.pendingUnlinkToken",
  },
  secureStorage: {
    get: sdk.secureGet,
    set: sdk.secureSet,
    remove: sdk.secureRemove,
  },
}));

vi.mock("@capacitor/push-notifications", () => ({
  PushNotifications: {
    addListener: sdk.addListener,
    checkPermissions: sdk.checkPermissions,
    register: sdk.register,
    createChannel: sdk.createChannel,
  },
}));

type PushModule = typeof import("./pushNotifications");

async function loadModule(): Promise<PushModule> {
  vi.resetModules();
  return import("./pushNotifications");
}

beforeEach(() => {
  sdk.addListener.mockReset().mockResolvedValue({ remove: vi.fn() });
  sdk.checkPermissions.mockReset().mockResolvedValue({ receive: "granted" });
  sdk.register.mockReset().mockResolvedValue(undefined);
  sdk.createChannel.mockReset().mockResolvedValue(undefined);
  sdk.secureSet.mockReset().mockResolvedValue(undefined);
  sdk.secureRemove.mockReset().mockResolvedValue(undefined);
  sdk.secureGet.mockReset().mockResolvedValue(null);
  window.localStorage.clear();
});

describe("native push init guard", () => {
  it("keeps the listener latch after a permission-probe failure so a retry cannot duplicate listeners", async () => {
    const mod = await loadModule();
    sdk.checkPermissions.mockRejectedValueOnce(new Error("plugin unavailable"));

    await mod.initPushNotifications();
    // All four listeners attached before the probe failed; the latch stays set
    // (a post-attach failure must never cause a second set of listeners).
    expect(mod.getPushStatusSnapshot().listenerAttached).toBe(true);
    expect(sdk.addListener).toHaveBeenCalledTimes(4);

    await mod.initPushNotifications();
    expect(sdk.checkPermissions).toHaveBeenCalledTimes(1);
    expect(sdk.addListener).toHaveBeenCalledTimes(4);
    expect(mod.getPushStatusSnapshot().listenerAttached).toBe(true);
  });

  it("attaches listeners only once across concurrent + repeat calls", async () => {
    const mod = await loadModule();

    await Promise.all([mod.initPushNotifications(), mod.initPushNotifications()]);
    await mod.initPushNotifications();

    // registration + registrationError + received + actionPerformed = 4
    expect(sdk.addListener).toHaveBeenCalledTimes(4);
    expect(mod.getPushStatusSnapshot().listenerAttached).toBe(true);
  });
});

describe("device token storage", () => {
  it("migrates a legacy plaintext burg.device_token into secureStorage and scrubs it", async () => {
    const mod = await loadModule();
    window.localStorage.setItem("burg.device_token", "legacy-fcm-token");

    expect(mod.getCachedDeviceToken()).toBe("legacy-fcm-token");
    expect(sdk.secureSet).toHaveBeenCalledWith("notifications.deviceToken", "legacy-fcm-token");
    expect(window.localStorage.getItem("burg.device_token")).toBeNull();
  });
});
