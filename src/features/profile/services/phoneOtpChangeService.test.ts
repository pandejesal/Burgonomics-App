import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import { fail, ok, type ApiResult } from "@/core/network/http";
import {
  PHONE_IN_USE_MESSAGE,
  PhoneOtpChangeService,
  mapPhoneChangeOtpError,
  type PhoneChangeFirebaseUser,
  type PhoneOtpAdapter,
} from "./phoneOtpChangeService";
import type { PhoneChangeConfirmResult } from "./profileService";

type ConfirmFn = (
  newPhone: string,
  idempotencyKey: string,
) => Promise<ApiResult<PhoneChangeConfirmResult>>;

type FakeVerifier = {
  index: number;
  clear: Mock<() => void>;
};

interface Harness {
  service: PhoneOtpChangeService;
  adapter: {
    getCurrentUser: Mock<PhoneOtpAdapter["getCurrentUser"]>;
    createVerifier: Mock<PhoneOtpAdapter["createVerifier"]>;
    verifyPhoneNumber: Mock<PhoneOtpAdapter["verifyPhoneNumber"]>;
    buildCredential: Mock<PhoneOtpAdapter["buildCredential"]>;
    updatePhoneNumber: Mock<PhoneOtpAdapter["updatePhoneNumber"]>;
    reauthenticateWithCredential: Mock<PhoneOtpAdapter["reauthenticateWithCredential"]>;
  };
  confirmOnServer: Mock<ConfirmFn>;
  user: PhoneChangeFirebaseUser;
  verifiers: FakeVerifier[];
  setUser: (next: PhoneChangeFirebaseUser | null) => void;
}

const CURRENT_PHONE = "+919800000001";
const NEW_PHONE = "+919876543210";

function makeHarness(
  overrides: Partial<{
    confirmOnServer: Harness["confirmOnServer"];
    now: () => number;
    idempotencyKeyFactory: () => string;
  }> = {},
): Harness {
  let currentUser: PhoneChangeFirebaseUser | null = null;
  const user: PhoneChangeFirebaseUser = {
    uid: "user_1",
    phoneNumber: CURRENT_PHONE,
    getIdToken: vi.fn(async () => "fresh-id-token"),
  };
  currentUser = user;

  const verifiers: FakeVerifier[] = [];
  let credentialSerial = 0;
  let vidSerial = 0;

  const adapter = {
    getCurrentUser: vi.fn(() => currentUser),
    createVerifier: vi.fn(() => {
      const fake: FakeVerifier = {
        index: verifiers.length + 1,
        clear: vi.fn<() => void>(),
      };
      verifiers.push(fake);
      return fake;
    }),
    verifyPhoneNumber: vi.fn(async () => `vid_${++vidSerial}`),
    buildCredential: vi.fn((verificationId: string, code: string) => ({
      kind: "phone-credential",
      verificationId,
      code,
      serial: ++credentialSerial,
    })),
    updatePhoneNumber: vi.fn(async () => undefined),
    reauthenticateWithCredential: vi.fn(async () => undefined),
  };

  const confirmOnServer: Mock<ConfirmFn> =
    overrides.confirmOnServer ??
    vi.fn<ConfirmFn>(async (phone: string) =>
      ok({ phone, changed: true, idempotentReplay: false }),
    );

  const service = new PhoneOtpChangeService({
    adapter: adapter as unknown as PhoneOtpAdapter,
    confirmOnServer,
    now: overrides.now,
    idempotencyKeyFactory:
      overrides.idempotencyKeyFactory ??
      (() => `pc_test_${Math.random().toString(36).slice(2, 14)}`),
  });

  return {
    service,
    adapter: adapter as unknown as Harness["adapter"],
    confirmOnServer,
    user,
    verifiers,
    setUser: (next) => {
      currentUser = next;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("PhoneOtpChangeService state machine (Firebase OTP phone change)", () => {
  it("runs start → verify → updatePhoneNumber → token refresh → confirm in exact order with idempotency key", async () => {
    const h = makeHarness();
    const start = await h.service.startNewPhoneOtp("98765 43210");
    expect(start).toEqual({ status: "otp_sent", phoneE164: NEW_PHONE });
    expect(h.adapter.verifyPhoneNumber).toHaveBeenCalledTimes(1);
    expect(h.adapter.verifyPhoneNumber.mock.calls[0][0]).toBe(NEW_PHONE);
    expect(h.adapter.createVerifier).toHaveBeenCalledWith("phone-change-recaptcha-container");

    const result = await h.service.verifyOtpAndUpdatePhone("123456");
    expect(result).toEqual({ status: "completed", phoneE164: NEW_PHONE });

    expect(h.adapter.updatePhoneNumber).toHaveBeenCalledTimes(1);
    const [updatedUser, cred] = h.adapter.updatePhoneNumber.mock.calls[0];
    expect(updatedUser).toBe(h.user);
    expect(cred).toMatchObject({ verificationId: "vid_1", code: "123456" });

    expect(h.user.getIdToken).toHaveBeenCalledWith(true);
    const updateOrder = h.adapter.updatePhoneNumber.mock.invocationCallOrder[0];
    const tokenOrder = (h.user.getIdToken as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0];
    const confirmOrder = h.confirmOnServer.mock.invocationCallOrder[0];
    expect(updateOrder).toBeLessThan(tokenOrder);
    expect(tokenOrder).toBeLessThan(confirmOrder);

    expect(h.confirmOnServer).toHaveBeenCalledTimes(1);
    expect(h.confirmOnServer.mock.calls[0][0]).toBe(NEW_PHONE);
    expect(h.confirmOnServer.mock.calls[0][1]).toMatch(/^[A-Za-z0-9._:-]{8,128}$/);
    // Verifier cleaned up on completion.
    expect(h.verifiers[0].clear).toHaveBeenCalledTimes(1);
  });

  it("rejects invalid/same phone numbers and signed-out users before sending SMS", async () => {
    const h = makeHarness();
    const invalid = await h.service.startNewPhoneOtp("+16505553434");
    expect(invalid.status).toBe("error");
    if (invalid.status === "error") expect(invalid.code).toBe("INVALID_PHONE");

    const unchanged = await h.service.startNewPhoneOtp(CURRENT_PHONE);
    expect(unchanged.status).toBe("error");
    if (unchanged.status === "error") expect(unchanged.code).toBe("PHONE_UNCHANGED");

    h.setUser(null);
    const signedOut = await h.service.startNewPhoneOtp(NEW_PHONE);
    expect(signedOut.status).toBe("error");
    if (signedOut.status === "error") expect(signedOut.code).toBe("UNAUTHORIZED");

    expect(h.adapter.verifyPhoneNumber).not.toHaveBeenCalled();
    expect(h.confirmOnServer).not.toHaveBeenCalled();
  });

  it("wrong OTP shows curated copy and retry builds a NEW credential object (no reuse)", async () => {
    const h = makeHarness();
    h.adapter.updatePhoneNumber
      .mockRejectedValueOnce({
        code: "auth/invalid-verification-code",
        message: "Firebase raw message with phone +91...",
      })
      .mockResolvedValueOnce(undefined);

    await h.service.startNewPhoneOtp(NEW_PHONE);
    const wrong = await h.service.verifyOtpAndUpdatePhone("111111");
    expect(wrong.status).toBe("error");
    if (wrong.status === "error") {
      expect(wrong.message).toBe("Incorrect OTP — please try again.");
      expect(wrong.message).not.toContain("Firebase");
    }
    expect(h.confirmOnServer).not.toHaveBeenCalled();

    const okResult = await h.service.verifyOtpAndUpdatePhone("222222");
    expect(okResult.status).toBe("completed");
    const firstCred = h.adapter.updatePhoneNumber.mock.calls[0][1];
    const secondCred = h.adapter.updatePhoneNumber.mock.calls[1][1];
    expect(firstCred).not.toBe(secondCred);
    expect(secondCred).toMatchObject({ verificationId: "vid_1", code: "222222" });
    expect(h.confirmOnServer).toHaveBeenCalledTimes(1);
  });

  it("maps phone-number-already-exists and credential-already-in-use without merging or switching accounts", async () => {
    for (const code of ["auth/credential-already-in-use", "auth/phone-number-already-exists"]) {
      const h = makeHarness();
      h.adapter.updatePhoneNumber.mockRejectedValueOnce({ code, message: "raw provider detail" });
      await h.service.startNewPhoneOtp(NEW_PHONE);
      const res = await h.service.verifyOtpAndUpdatePhone("123456");
      expect(res.status).toBe("error");
      if (res.status === "error") {
        expect(res.message).toBe(PHONE_IN_USE_MESSAGE);
        expect(res.message).toBe(
          "This number is already linked to another account. Please use a different number or sign in to that account.",
        );
      }
      expect(h.confirmOnServer).not.toHaveBeenCalled();
      expect(h.adapter.reauthenticateWithCredential).not.toHaveBeenCalled();
      expect(h.user.phoneNumber).toBe(CURRENT_PHONE);
    }
  });

  it("handles auth/requires-recent-login by current-phone OTP reauth then FRESH new-phone OTP and FRESH credentials", async () => {
    const h = makeHarness();
    h.adapter.updatePhoneNumber
      .mockRejectedValueOnce({ code: "auth/requires-recent-login" })
      .mockResolvedValueOnce(undefined);

    await h.service.startNewPhoneOtp(NEW_PHONE);
    const firstAttempt = await h.service.verifyOtpAndUpdatePhone("111111");
    expect(firstAttempt.status).toBe("reauth_required");
    if (firstAttempt.status === "reauth_required") {
      expect(firstAttempt.currentPhoneE164).toBe(CURRENT_PHONE);
      expect(firstAttempt.phoneE164).toBe(NEW_PHONE);
    }

    // OTP #2 went to CURRENT phone on a fresh verifier (old verifier cleared).
    expect(h.adapter.verifyPhoneNumber.mock.calls[1][0]).toBe(CURRENT_PHONE);
    expect(h.verifiers).toHaveLength(2);
    expect(h.verifiers[0].clear).toHaveBeenCalledTimes(1);
    expect(h.confirmOnServer).not.toHaveBeenCalled();
    expect(h.adapter.updatePhoneNumber).toHaveBeenCalledTimes(1);

    // Verify reauth OTP → reauthenticates current user, then sends OTP #3 to NEW phone.
    const afterReauth = await h.service.verifyOtpAndUpdatePhone("222222");
    expect(h.adapter.reauthenticateWithCredential).toHaveBeenCalledTimes(1);
    const [reauthUser, reauthCred] = h.adapter.reauthenticateWithCredential.mock.calls[0];
    expect(reauthUser).toBe(h.user);
    expect(reauthCred).toMatchObject({ verificationId: "vid_2", code: "222222" });
    expect(afterReauth.status).toBe("new_otp_resent");
    expect(h.adapter.verifyPhoneNumber.mock.calls[2][0]).toBe(NEW_PHONE);
    expect(h.verifiers).toHaveLength(3);
    expect(h.verifiers[1].clear).toHaveBeenCalledTimes(1);

    // Verify the brand-new new-phone OTP → updatePhoneNumber with fresh credential.
    const final = await h.service.verifyOtpAndUpdatePhone("333333");
    expect(final).toEqual({ status: "completed", phoneE164: NEW_PHONE });
    expect(h.adapter.updatePhoneNumber).toHaveBeenCalledTimes(2);
    const firstUpdateCred = h.adapter.updatePhoneNumber.mock.calls[0][1];
    const secondUpdateCred = h.adapter.updatePhoneNumber.mock.calls[1][1];
    expect(secondUpdateCred).not.toBe(firstUpdateCred);
    expect(secondUpdateCred).toMatchObject({ verificationId: "vid_3", code: "333333" });
    expect(h.verifiers[2].clear).toHaveBeenCalledTimes(1);

    // One logical phone change keeps ONE idempotency key across reauth & retries.
    expect(h.confirmOnServer).toHaveBeenCalledTimes(1);
  });

  it("proactively runs current-phone reauth first when token auth_time is older than 4.5 minutes", async () => {
    const h = makeHarness();
    h.user.getIdTokenResult = vi.fn(async () => ({
      authTime: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
    }));
    const res = await h.service.startNewPhoneOtp(NEW_PHONE);
    expect(res.status).toBe("reauth_required");
    expect(h.adapter.verifyPhoneNumber).toHaveBeenCalledTimes(1);
    expect(h.adapter.verifyPhoneNumber.mock.calls[0][0]).toBe(CURRENT_PHONE);
  });

  it("Resend enforces 30s cooldown with fake timers and creates a fresh verifier + verificationId", async () => {
    vi.useFakeTimers();
    const h = makeHarness({ now: () => Date.now() });
    await h.service.startNewPhoneOtp(NEW_PHONE);

    const early = await h.service.resendNewPhoneOtp();
    expect(early.status).toBe("error");
    if (early.status === "error") expect(early.code).toBe("AUTH_OTP_COOLDOWN");
    expect(h.adapter.verifyPhoneNumber).toHaveBeenCalledTimes(1);
    expect(h.verifiers[0].clear).not.toHaveBeenCalled();

    vi.advanceTimersByTime(29_999);
    const stillEarly = await h.service.resendNewPhoneOtp();
    expect(stillEarly.status).toBe("error");
    expect(h.adapter.verifyPhoneNumber).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1);
    const resent = await h.service.resendNewPhoneOtp();
    expect(resent).toEqual({ status: "otp_sent", phoneE164: NEW_PHONE });
    expect(h.verifiers).toHaveLength(2);
    expect(h.verifiers[0].clear).toHaveBeenCalledTimes(1);
    expect(h.adapter.verifyPhoneNumber).toHaveBeenCalledTimes(2);

    // Verify now consumes the NEW verificationId, not the superseded vid_1.
    await h.service.verifyOtpAndUpdatePhone("123456");
    expect(h.adapter.updatePhoneNumber.mock.calls[0][1]).toMatchObject({
      verificationId: "vid_2",
      code: "123456",
    });
  });

  it("code-expired maps exact copy and unlocks immediate Resend", async () => {
    const h = makeHarness();
    h.adapter.updatePhoneNumber.mockRejectedValueOnce({ code: "auth/code-expired" });
    await h.service.startNewPhoneOtp(NEW_PHONE);
    const res = await h.service.verifyOtpAndUpdatePhone("123456");
    expect(res.status).toBe("error");
    if (res.status === "error") {
      expect(res.message).toBe("OTP expired — tap Resend to get a new code.");
    }
    const resent = await h.service.resendNewPhoneOtp();
    expect(resent.status).toBe("otp_sent");
    expect(h.verifiers).toHaveLength(2);
  });

  it("cancel/restart calls verifier.clear() and ignores late-resolving OTP sends after cancel", async () => {
    const h = makeHarness();
    await h.service.startNewPhoneOtp(NEW_PHONE);
    h.service.cancel();
    h.service.cancel();
    expect(h.verifiers[0].clear).toHaveBeenCalledTimes(1);

    const noSession = await h.service.verifyOtpAndUpdatePhone("123456");
    expect(noSession.status).toBe("error");
    if (noSession.status === "error") expect(noSession.code).toBe("NO_CHALLENGE");

    // Restart creates a brand-new verifier and succeeds cleanly.
    const restart = await h.service.startNewPhoneOtp(NEW_PHONE);
    expect(restart.status).toBe("otp_sent");
    expect(h.verifiers).toHaveLength(2);

    // In-flight send cancelled mid-SMS: late resolution must clear its own verifier.
    let resolveLate!: (vid: string) => void;
    h.adapter.verifyPhoneNumber.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          resolveLate = resolve;
        }),
    );
    const inflight = h.service.startNewPhoneOtp(NEW_PHONE);
    for (let tick = 0; tick < 30 && !resolveLate; tick += 1) {
      await Promise.resolve();
    }
    expect(resolveLate).toBeTypeOf("function");
    h.service.cancel();
    resolveLate("vid_late");
    const lateResult = await inflight;
    expect(lateResult.status).toBe("error");
    if (lateResult.status === "error") expect(lateResult.code).toBe("CANCELLED");
    expect(h.verifiers[2].clear).toHaveBeenCalledTimes(1);

    const afterLate = await h.service.verifyOtpAndUpdatePhone("123456");
    expect(afterLate.status).toBe("error");
    if (afterLate.status === "error") expect(afterLate.code).toBe("NO_CHALLENGE");
  });

  it("retries only the server confirm with the SAME idempotencyKey when confirm fails after Auth update", async () => {
    const confirmSpy = vi
      .fn<ConfirmFn>()
      .mockResolvedValueOnce(
        fail("SERVER_ERROR", "We couldn't update your phone number. Please try again.", true),
      )
      .mockResolvedValueOnce(ok({ phone: NEW_PHONE, changed: true, idempotentReplay: false }));
    const h = makeHarness({ confirmOnServer: confirmSpy });

    await h.service.startNewPhoneOtp(NEW_PHONE);
    const first = await h.service.verifyOtpAndUpdatePhone("123456");
    expect(first.status).toBe("error");
    if (first.status === "error") {
      expect(first.stepHint).toBe("confirm_retry");
    }
    // Verifier was already released right after updatePhoneNumber.
    expect(h.verifiers[0].clear).toHaveBeenCalledTimes(1);
    expect(h.adapter.updatePhoneNumber).toHaveBeenCalledTimes(1);

    // Retry via the standard verify entry point (as modal's Retry sync button does).
    const retry = await h.service.verifyOtpAndUpdatePhone("");
    expect(retry).toEqual({ status: "completed", phoneE164: NEW_PHONE });
    expect(h.adapter.updatePhoneNumber).toHaveBeenCalledTimes(1);
    expect(confirmSpy).toHaveBeenCalledTimes(2);
    expect(confirmSpy.mock.calls[0]).toEqual(confirmSpy.mock.calls[1]);
  });

  it("refuses to update or confirm if auth user identity changed mid-flow", async () => {
    const h = makeHarness();
    await h.service.startNewPhoneOtp(NEW_PHONE);
    h.setUser({
      uid: "user_2",
      phoneNumber: "+919111111111",
      getIdToken: vi.fn(async () => "other-token"),
    });
    const res = await h.service.verifyOtpAndUpdatePhone("123456");
    expect(res.status).toBe("error");
    if (res.status === "error") expect(res.code).toBe("AUTH_CHANGED");
    expect(h.adapter.updatePhoneNumber).not.toHaveBeenCalled();
    expect(h.confirmOnServer).not.toHaveBeenCalled();
  });

  it("maps too-many-requests, invalid-phone-number and network codes without raw messages", () => {
    expect(mapPhoneChangeOtpError({ code: "auth/too-many-requests" }).message).toBe(
      "Too many attempts — please try again later.",
    );
    expect(mapPhoneChangeOtpError({ code: "auth/invalid-phone-number" }).message).toBe(
      "Enter a valid 10-digit mobile number.",
    );
    expect(mapPhoneChangeOtpError({ code: "auth/network-request-failed" })).toMatchObject({
      retryable: true,
    });
    expect(
      mapPhoneChangeOtpError({ code: "auth/unknown", message: "sensitive raw detail" }).message,
    ).not.toContain("sensitive");
  });
});
