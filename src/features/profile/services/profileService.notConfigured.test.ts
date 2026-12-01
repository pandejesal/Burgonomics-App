/** @vitest-environment jsdom */
/**
 * Account deletion must fail closed on an unconfigured build.
 *
 * `requestDeleteAccount()` used to end with a baked-in production URL, so a local
 * or staging build that set no environment variable could POST
 * `/auth/deleteAccount` — erasing a REAL customer's account — against the
 * owner's production project. It now resolves through `functionsApiRoot()`,
 * which throws `FunctionsBaseNotConfiguredError`; the caller must report a
 * NON-retryable configuration failure with no request.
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
}));

import { profileService } from "./profileService";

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

describe("profileService.requestDeleteAccount on a build with no Functions base", () => {
  it("rejects with a non-retryable config code and no request", async () => {
    const res = await profileService.requestDeleteAccount();

    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error.code).toBe("PROFILE_NOT_CONFIGURED");
    expect(res.error.retryable).toBe(false);
    expect(res.error.message.length).toBeGreaterThan(0);
    // Deletion must never be sent to a guessed production origin.
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
