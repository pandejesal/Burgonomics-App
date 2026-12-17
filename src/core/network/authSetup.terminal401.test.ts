/**
 * Terminal 401 handling: when the forced token refresh fails, or the
 * retried request is STILL 401, the session is dead (revoked/disabled).
 * setupHttpAuth must expire it through the auth store (the same fence
 * sessionWatch uses) instead of leaving the store "authenticated" while
 * every request keeps failing.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const firebase = vi.hoisted(() => ({
  getIdToken: vi.fn(async (_force?: boolean) => "tok-1"),
}));
const authStoreMock = vi.hoisted(() => ({
  expireSession: vi.fn(async () => true),
}));

vi.mock("@/core/config/firebase", () => ({
  auth: {
    currentUser: { uid: "uid_terminal", getIdToken: firebase.getIdToken },
  },
}));
vi.mock("@/core/config/functionsBase", () => ({
  FUNCTIONS_BASE_ENV_VARS: ["VITE_FUNCTIONS_API_URL"],
  FunctionsBaseNotConfiguredError: class extends Error {},
  defaultFunctionsBase: () => "https://fn.test/api",
  defaultPaymentsBase: () => "https://fn.test/api/payments",
  functionsApiRoot: () => "https://fn.test/api",
}));
vi.mock("@/features/auth/state/authStore", () => ({
  useAuthStore: { getState: () => ({ expireSession: authStoreMock.expireSession }) },
}));

import { httpClient } from "@/core/network/httpClient";
import { setupHttpAuth } from "@/core/network/authSetup";

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

beforeAll(() => {
  setupHttpAuth();
});

beforeEach(() => {
  authStoreMock.expireSession.mockClear();
  firebase.getIdToken.mockReset().mockImplementation(async (force?: boolean) => {
    void force;
    return "tok-1";
  });
});

describe("setupHttpAuth terminal 401", () => {
  it("expires the session when the forced refresh fails", async () => {
    firebase.getIdToken.mockImplementation(async (force?: boolean) => {
      if (force) throw new Error("auth/user-token-expired");
      return "tok-1";
    });
    const fetchMock = vi.fn(async () => jsonResponse(401, { code: "UNAUTHENTICATED" }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(httpClient.get("/orders")).rejects.toThrow();

    expect(authStoreMock.expireSession).toHaveBeenCalledWith({ uid: "uid_terminal" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("expires the session when the retried request is still 401", async () => {
    firebase.getIdToken.mockImplementation(async (force?: boolean) =>
      force ? "tok-2" : "tok-1",
    );
    const fetchMock = vi.fn(async () => jsonResponse(401, { code: "UNAUTHENTICATED" }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(httpClient.get("/orders")).rejects.toThrow();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(authStoreMock.expireSession).toHaveBeenCalledWith({ uid: "uid_terminal" });
  });
});
