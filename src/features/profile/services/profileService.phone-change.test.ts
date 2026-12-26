import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const authState: {
    currentUser: { uid: string; getIdToken: (forceRefresh?: boolean) => Promise<string> } | null;
  } = { currentUser: null };
  const appConfig = {
    integrations: { paymentsApiBaseUrl: "https://api.burgonomics.test" },
  };
  const getAppCheckToken = vi.fn(async () => "appcheck-tok");
  const fetchMock = vi.fn();
  return { authState, appConfig, getAppCheckToken, fetchMock };
});

vi.mock("@/core/config/firebase", () => ({
  db: { __fake: true },
  auth: mocks.authState,
  getAppCheckToken: mocks.getAppCheckToken,
}));
vi.mock("@/core/config/env", () => ({
  appConfig: mocks.appConfig,
}));
vi.mock("@/core/logging/logger", () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

import { profileService } from "./profileService";
import { profileRepository } from "@/features/profile/repositories/ProfileRepository";
import { useAuthStore } from "@/features/auth/state/authStore";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

beforeAll(() => {
  vi.stubGlobal("fetch", mocks.fetchMock);
});

beforeEach(() => {
  mocks.fetchMock.mockReset();
  mocks.getAppCheckToken.mockClear();
  mocks.appConfig.integrations.paymentsApiBaseUrl = "https://api.burgonomics.test";
  useAuthStore.setState({
    user: { id: "user_a", phone: "+919800000001" },
    isBootstrapped: true,
  });
  mocks.authState.currentUser = {
    uid: "user_a",
    getIdToken: vi.fn(async () => "id-token-a"),
  };
});

describe("profileService phone-change flow (P-69)", () => {
  it("refuses both requestPhoneChange and confirmPhoneChange on split identity without calling fetch", async () => {
    mocks.authState.currentUser = {
      uid: "user_b",
      getIdToken: vi.fn(async () => "id-token-b"),
    };

    const req = await profileService.requestPhoneChange("9800000002");
    const conf = await profileService.confirmPhoneChange("9800000002", "pc-key-0001");

    expect(req.success).toBe(false);
    expect(conf.success).toBe(false);
    if (!req.success) expect(req.error.code).toBe("AUTH_CHANGED");
    if (!conf.success) expect(conf.error.code).toBe("AUTH_CHANGED");
    expect(mocks.fetchMock).not.toHaveBeenCalled();
  });

  it("rejects invalid or non-+91 phone input before touching Firebase or network", async () => {
    const req = await profileService.requestPhoneChange("+16505553434");
    const conf = await profileService.confirmPhoneChange("98000abc0002");

    expect(req.success).toBe(false);
    expect(conf.success).toBe(false);
    if (!req.success) expect(req.error.code).toBe("INVALID_PHONE");
    if (!conf.success) expect(conf.error.code).toBe("INVALID_PHONE");
    expect(mocks.fetchMock).not.toHaveBeenCalled();
  });

  it("fails closed with PROFILE_NOT_CONFIGURED before requesting App Check when base URL is unset", async () => {
    mocks.appConfig.integrations.paymentsApiBaseUrl = "";
    vi.stubEnv("VITE_PETPOOJA_PROXY_URL", "");
    vi.stubEnv("VITE_FUNCTIONS_API_URL", "");
    vi.stubEnv("VITE_FIREBASE_PROJECT_ID", "");
    try {
      const req = await profileService.requestPhoneChange("9800000002");
      const conf = await profileService.confirmPhoneChange("9800000002");

      expect(req.success).toBe(false);
      expect(conf.success).toBe(false);
      if (!req.success) expect(req.error.code).toBe("PROFILE_NOT_CONFIGURED");
      if (!conf.success) expect(conf.error.code).toBe("PROFILE_NOT_CONFIGURED");
      expect(mocks.getAppCheckToken).not.toHaveBeenCalled();
      expect(mocks.fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("requestPhoneChange sends Bearer + AppCheck headers and maps fail-closed 503 honestly", async () => {
    mocks.fetchMock.mockResolvedValueOnce(
      jsonResponse(503, {
        code: "PHONE_CHANGE_PROVIDER_UNCONFIGURED",
        error: "Server-side SMS verification is not configured.",
      }),
    );

    const res = await profileRepository.requestPhoneChange("9800000002");
    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.error.code).toBe("PHONE_CHANGE_PROVIDER_UNCONFIGURED");
      expect(res.error.message).toMatch(/SMS verification/i);
    }

    const [url, init] = mocks.fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.burgonomics.test/auth/phoneChange/request");
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({
      Authorization: "Bearer id-token-a",
      "X-Firebase-AppCheck": "appcheck-tok",
    });
    expect(JSON.parse(String(init.body))).toEqual({ newPhone: "+919800000002" });
  });

  it("requestPhoneChange refuses a 2xx response missing challengeId", async () => {
    mocks.fetchMock.mockResolvedValueOnce(jsonResponse(200, { ok: true }));
    const res = await profileService.requestPhoneChange("9800000002");
    expect(res.success).toBe(false);
    if (!res.success) expect(res.error.code).toBe("SERVER_ERROR");
  });

  it("confirmPhoneChange handles success, replay, and typed refusals cleanly", async () => {
    mocks.fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        success: true,
        phone: "+919800000002",
        changed: true,
        idempotentReplay: false,
        requestId: "pc_abc123",
        auditLogId: "aud_1",
      }),
    );

    const okRes = await profileRepository.confirmPhoneChange("9800000002", "pc-key-0001");
    expect(okRes).toEqual({
      success: true,
      data: {
        phone: "+919800000002",
        changed: true,
        idempotentReplay: false,
        requestId: "pc_abc123",
        auditLogId: "aud_1",
      },
    });
    const [url, init] = mocks.fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.burgonomics.test/auth/phoneChange/confirm");
    expect(init.headers).toMatchObject({
      Authorization: "Bearer id-token-a",
      "X-Firebase-AppCheck": "appcheck-tok",
    });
    expect(JSON.parse(String(init.body))).toEqual({
      newPhone: "+919800000002",
      idempotencyKey: "pc-key-0001",
    });

    mocks.fetchMock.mockResolvedValueOnce(
      jsonResponse(403, { code: "PHONE_NOT_VERIFIED", error: "raw detail" }),
    );
    const unverified = await profileService.confirmPhoneChange("9800000002");
    expect(unverified.success).toBe(false);
    if (!unverified.success) expect(unverified.error.code).toBe("PHONE_NOT_VERIFIED");

    mocks.fetchMock.mockResolvedValueOnce(
      jsonResponse(409, { code: "IDEMPOTENCY_CONFLICT", error: "raw detail" }),
    );
    const conflict = await profileService.confirmPhoneChange("9800000002", "pc-key-0001");
    expect(conflict.success).toBe(false);
    if (!conflict.success) expect(conflict.error.code).toBe("IDEMPOTENCY_CONFLICT");

    mocks.fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { success: true, phone: "+919999999999", changed: true }),
    );
    const mismatchedEcho = await profileService.confirmPhoneChange("9800000002");
    expect(mismatchedEcho.success).toBe(false);
    if (!mismatchedEcho.success) expect(mismatchedEcho.error.code).toBe("SERVER_ERROR");
  });
});
