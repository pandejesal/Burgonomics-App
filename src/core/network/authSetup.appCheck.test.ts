import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * P-43 App Check monitor-mode header attachment (client side):
 *  - `setupHttpAuth` attaches X-Firebase-AppCheck on allowed API origins via
 *    httpClient (covering `/orders/rate` and other httpClient callers), never
 *    lets a token-fetch failure block the request, and never leaks either
 *    token off-origin.
 *  - `notificationsService` attaches X-Firebase-AppCheck on all four server
 *    calls (GET/POST preferences, registerToken, unregisterToken) and degrades
 *    to bearer-only when App Check is unconfigured or fails.
 */

const mocks = vi.hoisted(() => ({
  getAppCheckToken: vi.fn(async (): Promise<string | null> => "appcheck-tok-1"),
  getIdToken: vi.fn(async () => "id-token-123"),
  fetchWithTimeout: vi.fn(
    async (_url: string, _init?: any) =>
      new Response(
        JSON.stringify({
          success: true,
          exists: true,
          version: 1,
          notificationPrefs: {
            offers: true,
            orderUpdates: true,
            announcements: true,
            supportReplies: true,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  ),
}));

vi.mock("@/core/config/firebase", () => ({
  auth: {
    currentUser: { uid: "u1", getIdToken: mocks.getIdToken },
  },
  getAppCheckToken: mocks.getAppCheckToken,
}));

vi.mock("@/core/config/functionsBase", () => ({
  FUNCTIONS_BASE_ENV_VARS: ["VITE_FUNCTIONS_API_URL"],
  FunctionsBaseNotConfiguredError: class extends Error {},
  defaultFunctionsBase: () => "https://fn.test/api",
  defaultPaymentsBase: () => "https://fn.test/api/payments",
  functionsApiRoot: () => "https://fn.test/api",
}));

vi.mock("@/core/network/fetchWithTimeout", () => ({
  fetchWithTimeout: mocks.fetchWithTimeout,
  MAX_RETRY_AFTER_MS: 60_000,
  parseRetryAfterMs: () => null,
}));

vi.mock("@/features/settings/state/notificationPrefsStore", () => ({
  getInstallationId: () => "inst_1",
}));
vi.mock("@/shared/platform/platform", () => ({ getPlatform: () => "web" }));
vi.mock("@/shared/platform/pushNotifications", () => ({ getCachedDeviceToken: () => null }));

import { httpClient } from "@/core/network/httpClient";
import { setupHttpAuth } from "@/core/network/authSetup";
import {
  getNotificationPreferences,
  updateNotificationPreferences,
  notificationsService,
} from "@/features/notifications/services/notificationsService";

const fetchMock = vi.fn(
  async (_url: string, _init?: RequestInit) =>
    new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
);

beforeAll(() => {
  vi.stubGlobal("fetch", fetchMock);
  setupHttpAuth();
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getAppCheckToken.mockResolvedValue("appcheck-tok-1");
  fetchMock.mockClear();
  mocks.fetchWithTimeout.mockClear();
});

afterEach(() => {
  mocks.getAppCheckToken.mockReset();
  mocks.getAppCheckToken.mockResolvedValue("appcheck-tok-1");
});

describe("authSetup App Check header on httpClient", () => {
  it("sends both bearer and X-Firebase-AppCheck on an allowed Functions URL (e.g. /orders/rate)", async () => {
    await httpClient.post("https://fn.test/api/orders/rate", { orderId: "o1", stars: 5 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const headers = fetchMock.mock.calls[0][1]?.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer id-token-123");
    expect(headers["x-firebase-appcheck"]).toBe("appcheck-tok-1");
  });

  it("still sends the request with bearer token when App Check throws or returns null", async () => {
    mocks.getAppCheckToken.mockRejectedValueOnce(new Error("app check unavailable"));
    await httpClient.post("https://fn.test/api/orders/rate", { orderId: "o2", stars: 4 });
    let headers = fetchMock.mock.calls[0][1]?.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer id-token-123");
    expect(headers["x-firebase-appcheck"]).toBeUndefined();

    mocks.getAppCheckToken.mockResolvedValueOnce(null);
    await httpClient.post("https://fn.test/api/orders/customerCancel", { orderId: "o3" });
    headers = fetchMock.mock.calls[1][1]?.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer id-token-123");
    expect(headers["x-firebase-appcheck"]).toBeUndefined();
  });

  it("attaches neither credential and strips caller-supplied tokens off-origin", async () => {
    await httpClient.post(
      "https://evil.example.com/orders/rate",
      {},
      {
        headers: { "x-firebase-appcheck": "caller-token", authorization: "Bearer caller-bearer" },
      },
    );
    const headers = fetchMock.mock.calls[0][1]?.headers as Record<string, string>;
    expect(headers.authorization).toBeUndefined();
    expect(headers["x-firebase-appcheck"]).toBeUndefined();
  });
});

describe("notificationsService App Check header on all four server calls", () => {
  const PREFS = {
    offers: true,
    orderUpdates: true,
    announcements: true,
    supportReplies: true,
  };

  async function runAllFour(): Promise<Array<Record<string, string>>> {
    await getNotificationPreferences("inst_1");
    await updateNotificationPreferences({
      installationId: "inst_1",
      prefs: PREFS,
      expectedVersion: 0,
      mutationId: "m1",
    });
    await notificationsService.registerDeviceToken("fcm_token_1");
    await notificationsService.unlinkUserFromDeviceToken("u1", "fcm_token_1");
    return mocks.fetchWithTimeout.mock.calls.map(
      (call) => (call[1] as { headers: Record<string, string> }).headers,
    );
  }

  it("attaches X-Firebase-AppCheck on GET/POST preferences, registerToken and unregisterToken", async () => {
    const headersList = await runAllFour();
    expect(headersList).toHaveLength(4);
    const paths = mocks.fetchWithTimeout.mock.calls.map((c) => String(c[0]));
    expect(paths[0]).toContain("/notifications/preferences");
    expect(paths[1]).toContain("/notifications/preferences");
    expect(paths[2]).toContain("/notifications/registerToken");
    expect(paths[3]).toContain("/notifications/unregisterToken");
    for (const headers of headersList) {
      expect(headers["X-Firebase-AppCheck"]).toBe("appcheck-tok-1");
      expect(headers.Authorization).toBe("Bearer id-token-123");
    }
  });

  it("never breaks the calls when App Check token fetch fails", async () => {
    mocks.getAppCheckToken.mockRejectedValue(new Error("unconfigured"));
    const results: any[] = [];
    results.push(await getNotificationPreferences("inst_1"));
    results.push(await notificationsService.registerDeviceToken("fcm_token_1"));
    results.push(await notificationsService.unlinkUserFromDeviceToken("u1", "fcm_token_1"));
    expect(results[0].status).toBe("synced");
    expect(results[1].success).toBe(true);
    expect(results[2]).toBe("ok");
    const calls = mocks.fetchWithTimeout.mock.calls;
    expect(calls.length).toBe(3);
    for (const call of calls) {
      const headers = (call[1] as { headers: Record<string, string> }).headers;
      expect(headers["X-Firebase-AppCheck"]).toBeUndefined();
      expect(headers.Authorization).toBe("Bearer id-token-123");
    }
  });
});
