import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

/**
 * Regression fences:
 *  - bootstrap: a logout landing during the live-session persist, or during
 *    a silent refresh, must not be undone by stale bootstrap branches that
 *    lacked an identity-epoch check (live persist, corrupt/mismatch clears,
 *    refresh failure, catch-all).
 *  - verify: a persistence failure for an abandoned (epoch-fenced) attempt
 *    must release only its own tokens, never clear a newer login's tokens
 *    or clobber its status.
 */

import { useAuthStore, __setAuthRepositoryForTests } from "../src/features/auth/state/authStore";
import { AuthRepository } from "../src/features/auth/repositories/AuthRepository";
import type { AuthSessionRef } from "../src/features/auth/services/authService";
import { secureStorage, SECURE_KEYS } from "../src/core/storage/secureStorage";
import { ok, fail } from "../src/core/network/http";
import { profileRepository } from "../src/features/profile/repositories/ProfileRepository";
import { notificationsService } from "../src/features/notifications/services/notificationsService";

const PHONE_A = "9825012345";
const PHONE_B = "9876500001";
const USER_A = { id: "uid_synthetic_a", phone: `+91${PHONE_A}`, name: "Synthetic A" };
const USER_B = { id: "uid_synthetic_b", phone: `+91${PHONE_B}`, name: "Synthetic B" };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = reject;
  });
  return { promise, resolve, reject };
}

function makeService() {
  return {
    requestOtp: vi.fn(),
    verifyOtp: vi.fn(),
    refresh: vi.fn(),
    logout: vi.fn(async () => ok(null)),
    cancelChallenge: vi.fn(),
    discardConfirmedSession: vi.fn(async (_ref: AuthSessionRef) => undefined),
  };
}

let service: ReturnType<typeof makeService>;

function resetStore() {
  useAuthStore.setState({
    status: "idle",
    user: null,
    accessToken: null,
    refreshToken: null,
    challenge: null,
    isBootstrapped: false,
    error: null,
  });
}

function challengeFor(phone: string) {
  return {
    otpToken: `+91${phone}`,
    phone,
    requestedAt: Date.now(),
    resendAfterSec: 60,
  };
}

async function clearStorage() {
  await Promise.all([
    secureStorage.remove(SECURE_KEYS.ACCESS_TOKEN),
    secureStorage.remove(SECURE_KEYS.REFRESH_TOKEN),
    secureStorage.remove(SECURE_KEYS.USER),
  ]);
}

describe("auth fences regression", () => {
  beforeEach(async () => {
    resetStore();
    service = makeService();
    __setAuthRepositoryForTests(new AuthRepository(service as never));
    vi.spyOn(profileRepository, "refresh").mockResolvedValue(ok(null));
    vi.spyOn(notificationsService, "linkUserToDeviceToken").mockResolvedValue(ok(null));
    await clearStorage();
  });

  afterEach(() => {
    __setAuthRepositoryForTests(null);
    vi.restoreAllMocks();
  });

  it("stale live-session bootstrap does not resurrect a mid-persist logout", async () => {
    const liveProbe = vi.fn(async () => ({
      uid: USER_A.id,
      phone: USER_A.phone,
      accessToken: "access_live",
      refreshToken: "refresh_live",
    }));
    const gate = deferred<void>();
    const originalSet = secureStorage.set.bind(secureStorage);
    vi.spyOn(secureStorage, "set").mockImplementation(async (key: string, value: string) => {
      if (key === SECURE_KEYS.ACCESS_TOKEN && value === "access_live") await gate.promise;
      await originalSet(key, value);
    });

    const booting = useAuthStore.getState().bootstrap(undefined, liveProbe);
    await vi.waitFor(() => expect(liveProbe).toHaveBeenCalledTimes(1));

    const loggingOut = useAuthStore.getState().logout();
    gate.resolve();
    await Promise.all([booting, loggingOut]);

    const state = useAuthStore.getState();
    expect(state.status).toBe("guest");
    expect(state.user).toBeNull();
    expect(state.isBootstrapped).toBe(true);
    expect(profileRepository.refresh).not.toHaveBeenCalled();
    expect(notificationsService.linkUserToDeviceToken).not.toHaveBeenCalled();
    expect(await secureStorage.get(SECURE_KEYS.ACCESS_TOKEN)).toBeNull();
  });

  it("stale refresh failure does not clobber a mid-refresh logout with session_expired", async () => {
    const header = btoa(JSON.stringify({ alg: "HS256", typ: "JWT" }));
    const payload = btoa(
      JSON.stringify({
        sub: USER_A.id,
        iat: Math.floor(Date.now() / 1000) - 7200,
        exp: Math.floor(Date.now() / 1000) - 3600,
      }),
    );
    await Promise.all([
      secureStorage.set(SECURE_KEYS.ACCESS_TOKEN, `${header}.${payload}.sig`),
      secureStorage.set(SECURE_KEYS.REFRESH_TOKEN, "refresh_old"),
      secureStorage.set(SECURE_KEYS.USER, JSON.stringify(USER_A)),
    ]);

    const gate = deferred<ReturnType<typeof ok>>();
    service.refresh.mockReturnValueOnce(gate.promise);

    const booting = useAuthStore.getState().bootstrap(async () => USER_A.id);
    await vi.waitFor(() => expect(service.refresh).toHaveBeenCalledTimes(1));

    await useAuthStore.getState().logout();
    gate.resolve(fail("AUTH_REFRESH_FAILED", "No active firebase session."));
    await booting;

    const state = useAuthStore.getState();
    expect(state.status).toBe("guest");
    expect(state.user).toBeNull();
    expect(state.isBootstrapped).toBe(true);
    expect(await secureStorage.get(SECURE_KEYS.ACCESS_TOKEN)).toBeNull();
  });

  it("fenced verify persist failure does not clear a newer login's tokens", async () => {
    const payloadA = ok({
      accessToken: "access_a",
      refreshToken: "refresh_a",
      user: USER_A,
      sessionRef: { uid: USER_A.id, refreshToken: "refresh_a" },
    });
    const payloadB = ok({
      accessToken: "access_b",
      refreshToken: "refresh_b",
      user: USER_B,
      sessionRef: { uid: USER_B.id, refreshToken: "refresh_b" },
    });
    service.verifyOtp.mockImplementation(async (otpToken: string) =>
      otpToken.includes(PHONE_A) ? payloadA : payloadB,
    );
    service.requestOtp.mockResolvedValue(
      ok({
        otpToken: `+91${PHONE_B}`,
        expiresInSec: 300,
        resendAfterSec: 60,
        deliveryMethod: "sms" as const,
      }),
    );

    const gate = deferred<void>();
    const originalSet = secureStorage.set.bind(secureStorage);
    vi.spyOn(secureStorage, "set").mockImplementation(async (key: string, value: string) => {
      const isA =
        value === "access_a" || value === "refresh_a" || value.includes(USER_A.id);
      if (isA) {
        await gate.promise;
        throw new Error("quota exceeded");
      }
      await originalSet(key, value);
    });

    useAuthStore.setState({ status: "otp_sent", challenge: challengeFor(PHONE_A) });
    const pendingA = useAuthStore.getState().verifyOtp("111111");
    await vi.waitFor(() => expect(service.verifyOtp).toHaveBeenCalledTimes(1));

    useAuthStore.getState().changePhone();
    const freshRequest = await useAuthStore.getState().requestOtp(PHONE_B);
    expect(freshRequest.ok).toBe(true);

    const pendingB = useAuthStore.getState().verifyOtp("222222");
    gate.resolve();

    const [resultA, resultB] = await Promise.all([pendingA, pendingB]);
    expect(resultA.ok).toBe(false);
    expect(resultB.ok).toBe(true);

    const state = useAuthStore.getState();
    expect(state.status).toBe("authenticated");
    expect(state.user?.id).toBe(USER_B.id);
    expect(await secureStorage.get(SECURE_KEYS.ACCESS_TOKEN)).toBe("access_b");
    expect(service.discardConfirmedSession).toHaveBeenCalledWith({
      uid: USER_A.id,
      refreshToken: "refresh_a",
    });
  });
});
