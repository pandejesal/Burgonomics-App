/** @vitest-environment jsdom */
/**
 * Failed-unlink sign-out left `webPushListenerAttached` set for the page
 * session while `clearCachedDeviceToken()` removed the cached token.
 * `requestPushPermissions` then short-circuited on the listener guard and
 * returned false forever: re-enabling push in the same session never reached
 * `setupWebPush`, so the token was neither re-minted nor re-registered.
 * The guard must only short-circuit when a cached token still exists.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sdk = vi.hoisted(() => ({
  getToken: vi.fn<(...args: unknown[]) => Promise<string | null>>(),
  onMessage: vi.fn(),
  registerDeviceToken: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  reconcilePendingUnlink: vi.fn<(...args: unknown[]) => Promise<string>>(),
  requestPermission: vi.fn<() => Promise<string>>(),
  permission: "granted" as "granted" | "denied" | "default",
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
  normalizeNotificationCategory: () => "general",
  useNotificationsStore: { getState: () => ({ push: vi.fn() }) },
}));

vi.mock("@/features/notifications/services/notificationsService", () => ({
  notificationsService: { registerDeviceToken: sdk.registerDeviceToken },
}));

vi.mock("@/features/notifications/services/notificationInbox", () => ({
  readInboxNotification: vi.fn(async () => null),
  currentAuthUid: vi.fn(async () => null),
}));

vi.mock("@/features/notifications/services/pendingUnlink", () => ({
  reconcilePendingUnlinkOnRegistration: sdk.reconcilePendingUnlink,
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

vi.mock("firebase/messaging", () => ({
  getMessaging: vi.fn(() => ({})),
  getToken: sdk.getToken,
  isSupported: vi.fn(async () => true),
  onMessage: sdk.onMessage,
}));

vi.mock("@/core/config/firebase", () => ({ app: {} }));

type PushModule = typeof import("./pushNotifications");

async function loadModule(): Promise<PushModule> {
  vi.resetModules();
  return import("./pushNotifications");
}

beforeEach(() => {
  sdk.getToken.mockReset();
  sdk.onMessage.mockClear();
  sdk.registerDeviceToken.mockReset().mockResolvedValue({ success: true });
  sdk.reconcilePendingUnlink.mockReset().mockResolvedValue("none");
  sdk.requestPermission.mockReset().mockResolvedValue("granted");
  sdk.permission = "granted";

  const notificationStub = {
    get permission() {
      return sdk.permission;
    },
    requestPermission: sdk.requestPermission,
  };
  Object.defineProperty(window, "Notification", {
    value: notificationStub,
    configurable: true,
  });
  Object.defineProperty(globalThis, "Notification", {
    value: notificationStub,
    configurable: true,
  });
  Object.defineProperty(navigator, "serviceWorker", {
    value: { register: vi.fn(async () => ({})) },
    configurable: true,
  });
  (import.meta.env as Record<string, string | undefined>).VITE_FCM_VAPID_KEY = "test-vapid-key";
  localStorage.clear();
});

afterEach(() => {
  delete (import.meta.env as Record<string, string | undefined>).VITE_FCM_VAPID_KEY;
});

describe("requestPushPermissions — listener attached but token cleared", () => {
  it("re-mints and re-registers instead of short-circuiting on the listener", async () => {
    sdk.getToken.mockResolvedValueOnce("token-old").mockResolvedValueOnce("token-new");
    const push = await loadModule();

    expect(await push.requestPushPermissions()).toBe(true);
    expect(push.getCachedDeviceToken()).toBe("token-old");
    expect(push.getPushStatusSnapshot().listenerAttached).toBe(true);
    expect(sdk.onMessage).toHaveBeenCalledTimes(1);

    // Sign-out after a failed device unlink: secure copy kept, cache cleared,
    // but the foreground listener stays attached for this page session.
    push.clearCachedDeviceToken();
    expect(push.getCachedDeviceToken()).toBeNull();
    expect(push.getPushStatusSnapshot().listenerAttached).toBe(true);

    expect(await push.requestPushPermissions()).toBe(true);
    expect(sdk.getToken).toHaveBeenCalledTimes(2);
    expect(sdk.registerDeviceToken).toHaveBeenLastCalledWith("token-new");
    expect(push.getCachedDeviceToken()).toBe("token-new");
    // setupWebPush must not attach a second foreground listener.
    expect(sdk.onMessage).toHaveBeenCalledTimes(1);
  });

  it("still short-circuits without re-minting while a cached token exists", async () => {
    sdk.getToken.mockResolvedValue("token-live");
    const push = await loadModule();

    expect(await push.requestPushPermissions()).toBe(true);
    expect(await push.requestPushPermissions()).toBe(true);
    expect(sdk.getToken).toHaveBeenCalledTimes(1);
    expect(sdk.registerDeviceToken).toHaveBeenCalledTimes(1);
  });

  it("falls through to the permission prompt when the token was cleared", async () => {
    sdk.getToken.mockResolvedValueOnce("token-old").mockResolvedValueOnce("token-new");
    const push = await loadModule();

    expect(await push.requestPushPermissions()).toBe(true);
    push.clearCachedDeviceToken();
    sdk.permission = "default";

    expect(await push.requestPushPermissions()).toBe(true);
    expect(sdk.requestPermission).toHaveBeenCalledTimes(1);
    expect(sdk.registerDeviceToken).toHaveBeenLastCalledWith("token-new");
  });
});
