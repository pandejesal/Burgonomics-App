import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * P-69 updated contract (owner-approved Firebase Phone OTP flow):
 * The customer phone-change OTP is now sent by Firebase Phone Auth in the client
 * (`phoneOtpChangeService`), NOT by a server SMS vendor. The legacy
 * `/auth/phoneChange/request` 503 stub is therefore never called by the client,
 * and `requestPhoneChange` was removed from the service/repository.
 * `confirmPhoneChange` stays a strict HTTP contract test against
 * `POST /auth/phoneChange/confirm` with `{ newPhone, idempotencyKey }`.
 */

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

describe("profileService phone-change confirm flow (P-69, Firebase OTP)", () => {
  it("never exposes or calls the legacy /auth/phoneChange/request stub", async () => {
    expect("requestPhoneChange" in profileService).toBe(false);
    expect("requestPhoneChange" in profileRepository).toBe(false);

    mocks.fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        success: true,
        phone: "+919800000002",
        changed: true,
        idempotentReplay: false,
      }),
    );
    await profileRepository.confirmPhoneChange("9800000002", "pc-key-0001");

    for (const call of mocks.fetchMock.mock.calls) {
      expect(String(call[0])).not.toContain("/auth/phoneChange/request");
    }
  });

  it("refuses confirmPhoneChange on split identity without calling fetch", async () => {
    mocks.authState.currentUser = {
      uid: "user_b",
      getIdToken: vi.fn(async () => "id-token-b"),
    };

    const conf = await profileService.confirmPhoneChange("9800000002", "pc-key-0001");
    expect(conf.success).toBe(false);
    if (!conf.success) expect(conf.error.code).toBe("AUTH_CHANGED");
    expect(mocks.fetchMock).not.toHaveBeenCalled();
  });

  it("rejects invalid or non-+91 phone input before touching Firebase or network", async () => {
    const conf = await profileService.confirmPhoneChange("98000abc0002", "pc-key-0001");
    expect(conf.success).toBe(false);
    if (!conf.success) expect(conf.error.code).toBe("INVALID_PHONE");
    expect(mocks.fetchMock).not.toHaveBeenCalled();
  });

  it("fails closed with PROFILE_NOT_CONFIGURED before requesting App Check when base URL is unset", async () => {
    mocks.appConfig.integrations.paymentsApiBaseUrl = "";
    vi.stubEnv("VITE_PETPOOJA_PROXY_URL", "");
    vi.stubEnv("VITE_FUNCTIONS_API_URL", "");
    vi.stubEnv("VITE_FIREBASE_PROJECT_ID", "");
    try {
      const conf = await profileService.confirmPhoneChange("9800000002", "pc-key-0001");
      expect(conf.success).toBe(false);
      if (!conf.success) expect(conf.error.code).toBe("PROFILE_NOT_CONFIGURED");
      expect(mocks.getAppCheckToken).not.toHaveBeenCalled();
      expect(mocks.fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("confirmPhoneChange sends exact body, Bearer + AppCheck headers and handles success/replay", async () => {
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
    expect(mocks.fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = mocks.fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.burgonomics.test/auth/phoneChange/confirm");
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({
      Authorization: "Bearer id-token-a",
      "X-Firebase-AppCheck": "appcheck-tok",
    });
    expect(JSON.parse(String(init.body))).toEqual({
      newPhone: "+919800000002",
      idempotencyKey: "pc-key-0001",
    });

    mocks.fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        success: true,
        phone: "+919800000002",
        changed: false,
        idempotentReplay: true,
      }),
    );
    const replay = await profileService.confirmPhoneChange("9800000002", "pc-key-0001");
    expect(replay.success).toBe(true);
    if (replay.success) {
      expect(replay.data.idempotentReplay).toBe(true);
      expect(replay.data.changed).toBe(false);
    }
  });

  it("always sends a schema-valid idempotencyKey even when caller omits it", async () => {
    mocks.fetchMock.mockResolvedValue(
      jsonResponse(200, {
        success: true,
        phone: "+919800000002",
        changed: true,
        idempotentReplay: false,
      }),
    );

    await profileService.confirmPhoneChange("9800000002");
    const [, init] = mocks.fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["idempotencyKey", "newPhone"]);
    expect(typeof body.idempotencyKey).toBe("string");
    expect(body.idempotencyKey).toMatch(/^[A-Za-z0-9._:-]{8,128}$/);
  });

  it("maps server typed refusals cleanly without leaking raw provider detail", async () => {
    mocks.fetchMock.mockResolvedValueOnce(
      jsonResponse(403, { code: "PHONE_NOT_VERIFIED", error: "raw detail" }),
    );
    const unverified = await profileService.confirmPhoneChange("9800000002", "pc-key-0001");
    expect(unverified.success).toBe(false);
    if (!unverified.success) expect(unverified.error.code).toBe("PHONE_NOT_VERIFIED");

    mocks.fetchMock.mockResolvedValueOnce(
      jsonResponse(401, { code: "REAUTH_REQUIRED", error: "raw detail" }),
    );
    const reauth = await profileService.confirmPhoneChange("9800000002", "pc-key-0001");
    expect(reauth.success).toBe(false);
    if (!reauth.success) expect(reauth.error.code).toBe("REAUTH_REQUIRED");

    mocks.fetchMock.mockResolvedValueOnce(
      jsonResponse(409, { code: "IDEMPOTENCY_CONFLICT", error: "raw detail" }),
    );
    const conflict = await profileService.confirmPhoneChange("9800000002", "pc-key-0001");
    expect(conflict.success).toBe(false);
    if (!conflict.success) expect(conflict.error.code).toBe("IDEMPOTENCY_CONFLICT");

    mocks.fetchMock.mockResolvedValueOnce(
      jsonResponse(503, { code: "PHONE_CHANGE_UNAVAILABLE", error: "raw detail" }),
    );
    const unavailable = await profileService.confirmPhoneChange("9800000002", "pc-key-0001");
    expect(unavailable.success).toBe(false);
    if (!unavailable.success) {
      expect(unavailable.error.code).toBe("PHONE_CHANGE_UNAVAILABLE");
      expect(unavailable.error.retryable).toBe(true);
    }

    mocks.fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { success: true, phone: "+919999999999", changed: true }),
    );
    const mismatchedEcho = await profileService.confirmPhoneChange("9800000002", "pc-key-0001");
    expect(mismatchedEcho.success).toBe(false);
    if (!mismatchedEcho.success) expect(mismatchedEcho.error.code).toBe("SERVER_ERROR");
  });
});
