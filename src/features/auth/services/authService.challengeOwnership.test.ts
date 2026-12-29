/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConfirmationResult, RecaptchaVerifier } from "firebase/auth";

/**
 * P-54 service contract: challenge ownership by opaque ChallengeHandle +
 * `intentEpoch` from `authAttempts` instead of a single module-global
 * `confirmationResult` that another phone-number request overwrites.
 */

const sdk = vi.hoisted(() => ({
  auth: {
    currentUser: null as null | { uid: string; refreshToken: string },
    signOut: vi.fn(async () => {
      sdk.auth.currentUser = null;
    }),
    authStateReady: vi.fn(async () => undefined),
  },
  sendSms: vi.fn(),
  getDoc: vi.fn(),
  setDoc: vi.fn(),
}));

vi.mock("@/core/config/firebase", () => ({ auth: sdk.auth, db: {}, app: {} }));
vi.mock("firebase/auth", () => ({
  getAuth: () => sdk.auth,
  onAuthStateChanged: () => () => undefined,
  signOut: sdk.auth.signOut,
  RecaptchaVerifier: class {
    render = async () => 0;
    verify = async () => "token";
    clear = () => undefined;
  },
  signInWithPhoneNumber: sdk.sendSms,
}));
vi.mock("firebase/firestore", () => ({
  doc: (_db: unknown, _collection: string, id: string) => ({ id }),
  getDoc: sdk.getDoc,
  setDoc: sdk.setDoc,
}));
vi.mock("@/core/logging/logger", () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import { authService } from "@/features/auth/services/authService";
import { authAttempts } from "@/features/auth/state/authAttempts";
import {
  __resetAuthBindingsForTests,
  __setRecaptchaFactoryForTests,
  bindHost,
} from "@/features/auth/state/authBinding";

const PHONE_A = "9825000001";
const PHONE_B = "9825000002";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeUser(uid: string, refreshToken: string, phone: string) {
  return {
    uid,
    refreshToken,
    phoneNumber: `+${phone}`,
    getIdToken: async () => `id_${refreshToken}`,
  };
}

function fakeVerifier(): RecaptchaVerifier {
  return {
    clear: vi.fn(),
    render: vi.fn(async () => 0),
    verify: vi.fn(async () => "verified-token"),
  } as unknown as RecaptchaVerifier;
}

const elements: HTMLElement[] = [];

function mountFlowHost(flow: "login" | "otp" | "checkout", label: string): HTMLElement {
  const element = document.createElement("div");
  element.id = `recaptcha-host_${label}`;
  element.dataset.recaptchaFlow = flow;
  document.body.append(element);
  elements.push(element);
  const result = bindHost(flow, `host_${label}`, element);
  if (!result.ok) throw new Error(`bind failed: ${result.code}`);
  return element;
}

beforeEach(() => {
  __resetAuthBindingsForTests();
  __setRecaptchaFactoryForTests(() => fakeVerifier());
  sdk.auth.currentUser = null;
  sdk.auth.signOut.mockClear();
  sdk.sendSms.mockReset();
  sdk.getDoc.mockReset();
  sdk.setDoc.mockReset();
  sdk.getDoc.mockResolvedValue({
    exists: () => true,
    data: () => ({ fullName: "Owner", email: null }),
  });
  sdk.setDoc.mockResolvedValue(undefined);
  authService.cancelChallenge();
  authService.clearRecaptcha();
});

afterEach(() => {
  authService.cancelChallenge();
  __resetAuthBindingsForTests();
  __setRecaptchaFactoryForTests(null);
  for (const el of elements.splice(0)) el.remove();
});

describe("authService ChallengeHandle + intentEpoch ownership (P-54)", () => {
  it("issues an opaque handle per attempt with FlowId/HostId and never confirms B's challenge for A's handle", async () => {
    mountFlowHost("login", "login_owner");
    const confirmA = vi.fn(async () => ({ user: makeUser("uid_a", "ref_a", "+91" + PHONE_A) }));
    const confirmB = vi.fn(async () => ({ user: makeUser("uid_b", "ref_b", "+91" + PHONE_B) }));
    sdk.sendSms.mockResolvedValueOnce({ confirm: confirmA } as unknown as ConfirmationResult);
    sdk.sendSms.mockResolvedValueOnce({ confirm: confirmB } as unknown as ConfirmationResult);

    const first = await authService.requestOtp(PHONE_A, "sms", undefined, "login");
    expect(first.success).toBe(true);
    if (!first.success) return;
    expect(first.data.handle).toEqual(expect.any(String));
    expect(first.data.handle).not.toBe(first.data.otpToken);
    expect(first.data.flow).toBe("login");
    expect(first.data.hostId).toBe("recaptcha-host_login_owner");

    const second = await authService.requestOtp(PHONE_B, "sms", undefined, "login");
    expect(second.success).toBe(true);
    if (!second.success) return;
    expect(second.data.handle).not.toBe(first.data.handle);

    // The superseded handle A must never resolve to B's ConfirmationResult.
    const oldHandleVerify = await authService.verifyOtp(first.data.handle!, "111111");
    expect(oldHandleVerify.success).toBe(false);
    if (!oldHandleVerify.success) expect(oldHandleVerify.error.code).toBe("NO_CHALLENGE");
    expect(confirmA).not.toHaveBeenCalled();
    expect(confirmB).not.toHaveBeenCalled();

    const currentVerify = await authService.verifyOtp(second.data.handle!, "222222");
    expect(currentVerify.success).toBe(true);
    expect(confirmB).toHaveBeenCalledTimes(1);
    expect(confirmB).toHaveBeenCalledWith("222222");
    expect(confirmA).not.toHaveBeenCalled();
    if (currentVerify.success) expect(currentVerify.data.user.id).toBe("uid_b");
  });

  it("adopts a login challenge onto a mounted otp flow (no SMS) and resumeChallenge tracks ownership", async () => {
    mountFlowHost("login", "login_adopt");
    mountFlowHost("otp", "otp_adopt");
    const confirm = vi.fn(async () => ({
      user: makeUser("uid_adopt", "ref_adopt", `+91${PHONE_A}`),
    }));
    sdk.sendSms.mockResolvedValueOnce({ confirm } as unknown as ConfirmationResult);

    const requested = await authService.requestOtp(PHONE_A, "sms", undefined, "login");
    expect(requested.success).toBe(true);
    if (!requested.success) return;
    const { handle } = requested.data;
    expect(handle).toBeTruthy();
    if (!handle) return;

    expect(authService.resumeChallenge("login")?.handle).toBe(handle);
    expect(authService.resumeChallenge("otp")).toBeNull();

    // Without adoption, verifying with another flow is CHALLENGE_MISMATCH.
    const crossFlow = await authService.verifyOtp(handle, "123456", "checkout");
    expect(crossFlow.success).toBe(false);
    if (!crossFlow.success) expect(crossFlow.error.code).toBe("CHALLENGE_MISMATCH");
    expect(confirm).not.toHaveBeenCalled();

    expect(authService.adoptChallenge("otp", "not-the-handle")).toEqual({
      ok: false,
      code: "CHALLENGE_MISMATCH",
    });
    expect(authService.adoptChallenge("otp", handle)).toEqual({ ok: true });

    expect(sdk.sendSms).toHaveBeenCalledTimes(1);
    expect(authService.resumeChallenge("login")).toBeNull();
    expect(authService.resumeChallenge("otp")).toMatchObject({ handle, flow: "otp" });

    const verified = await authService.verifyOtp(handle, "123456", "otp");
    expect(verified.success).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledWith("123456");
  });

  it("rejects an adopt or verify once intentEpoch was invalidated after issue", async () => {
    mountFlowHost("login", "login_stale");
    mountFlowHost("otp", "otp_stale");
    const confirm = vi.fn();
    sdk.sendSms.mockResolvedValueOnce({ confirm } as unknown as ConfirmationResult);

    const requested = await authService.requestOtp(PHONE_A, "sms", undefined, "login");
    expect(requested.success).toBe(true);
    if (!requested.success || !requested.data.handle) return;
    const { handle } = requested.data;
    const epochAtIssue = authAttempts.getIntentEpoch();

    authAttempts.invalidateAuthAttempts("logout");
    expect(authAttempts.getIntentEpoch()).toBeGreaterThan(epochAtIssue);
    expect(authService.adoptChallenge("otp", handle)).toEqual({
      ok: false,
      code: "STALE_EPOCH",
    });
    const verify = await authService.verifyOtp(handle, "123456");
    expect(verify.success).toBe(false);
    if (!verify.success) expect(verify.error.code).toBe("STALE_EPOCH");
    expect(confirm).not.toHaveBeenCalled();
  });

  it("intentEpoch bumped mid-confirm discards only the exact minted session before returning", async () => {
    mountFlowHost("login", "login_midconfirm");
    const gate = deferred<{ user: ReturnType<typeof makeUser> }>();
    const confirm = vi.fn(() => gate.promise);
    sdk.sendSms.mockResolvedValueOnce({ confirm } as unknown as ConfirmationResult);

    const requested = await authService.requestOtp(PHONE_A, "sms", undefined, "login");
    expect(requested.success).toBe(true);
    if (!requested.success || !requested.data.handle) return;

    const verifying = authService.verifyOtp(requested.data.handle, "123456");
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));

    authAttempts.invalidateAuthAttempts("userReset");
    const minted = makeUser("uid_mid", "ref_mid", `+91${PHONE_A}`);
    sdk.auth.currentUser = minted;
    gate.resolve({ user: minted });

    const result = await verifying;
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).toBe("AUTH_VERIFY_CANCELLED");
    expect(sdk.auth.signOut).toHaveBeenCalledTimes(1);
  });

  it("intentEpoch bumped during Firestore profile sync blocks success and signs out the exact session", async () => {
    mountFlowHost("login", "login_duringdb");
    const docGate = deferred<{ exists: () => boolean; data: () => Record<string, unknown> }>();
    sdk.getDoc.mockReturnValueOnce(docGate.promise);
    const user = makeUser("uid_db", "ref_db", `+91${PHONE_A}`);
    sdk.sendSms.mockResolvedValueOnce({
      confirm: vi.fn(async () => ({ user })),
    } as unknown as ConfirmationResult);

    const requested = await authService.requestOtp(PHONE_A, "sms", undefined, "login");
    expect(requested.success).toBe(true);
    if (!requested.success || !requested.data.handle) return;

    const verifying = authService.verifyOtp(requested.data.handle, "123456");
    await vi.waitFor(() => expect(sdk.getDoc).toHaveBeenCalledTimes(1));
    sdk.auth.currentUser = user;
    // New phone-number request / cancelChallenge bumps intentEpoch mid-sync.
    authService.cancelChallenge();
    docGate.resolve({ exists: () => true, data: () => ({ fullName: "Late" }) });

    const result = await verifying;
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.code).toBe("AUTH_VERIFY_CANCELLED");
    expect(sdk.auth.signOut).toHaveBeenCalledTimes(1);
  });
});
