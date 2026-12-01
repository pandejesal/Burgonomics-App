/** @vitest-environment jsdom */
/**
 * Device-token registration must fail closed on an unconfigured build.
 *
 * `resolveApiBase()` used to end with a baked-in production URL, so a build with
 * no environment variables POSTed `registerToken` — a real device token — to the
 * owner's production project. It now resolves through `functionsApiRoot()`,
 * which throws `FunctionsBaseNotConfiguredError`; the caller must report a
 * NON-retryable configuration failure and make no request.
 *
 * The suite's own `.env` points `VITE_PAYMENTS_API_BASE_URL` at a live base, so
 * `appConfig` (evaluated once at import) is emptied here to model the build that
 * configured nothing; the Functions-base variables are cleared as well.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const env = import.meta.env as Record<string, string | undefined>;
const BASE_VARS = [
  "VITE_PETPOOJA_PROXY_URL",
  "VITE_FUNCTIONS_API_URL",
  "VITE_FIREBASE_PROJECT_ID",
] as const;
const savedEnv: Record<string, string | undefined> = {};

vi.mock("@/core/config/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/core/config/env")>();
  return {
    ...actual,
    appConfig: {
      ...actual.appConfig,
      integrations: { ...actual.appConfig.integrations, paymentsApiBaseUrl: "" },
    },
  };
});

vi.mock("@/core/config/firebase", () => ({
  auth: { currentUser: { uid: "uid_unconfigured", getIdToken: async () => "id-token" } },
  db: { __fake: true },
  getAppCheckToken: async () => null,
}));

import { notificationsService } from "./notificationsService";

const fetchMock = vi.fn();

beforeEach(() => {
  for (const key of BASE_VARS) {
    savedEnv[key] = env[key];
    delete env[key];
  }
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  for (const key of BASE_VARS) env[key] = savedEnv[key];
  vi.unstubAllGlobals();
});

describe("notificationsService on a build with no Functions base", () => {
  it("rejects registerDeviceToken with a non-retryable config code and no request", async () => {
    const res = await notificationsService.registerDeviceToken("fcm-token-unconfigured");

    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error.code).toBe("NOTIFICATIONS_NOT_CONFIGURED");
    expect(res.error.retryable).toBe(false);
    expect(res.error.message.length).toBeGreaterThan(0);
    // The device token must never be posted to a guessed production origin.
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
