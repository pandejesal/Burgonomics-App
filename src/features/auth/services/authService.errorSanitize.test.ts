/**
 * Error sanitization and flow-scoped resend tests for authService.
 *
 * Ensures raw Firebase/Firestore errors and PII (phone numbers, tokens, raw
 * error.message) never leak into customer-facing ApiFailure messages or raw
 * console.* dumps, while preserving error codes callers switch on.
 *
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConfirmationResult, RecaptchaVerifier } from "firebase/auth";

const sdk = vi.hoisted(() => ({
  auth: {
    currentUser: null as null | {
      uid: string;
      refreshToken: string;
      phoneNumber?: string;
      getIdToken: (forceRefresh?: boolean) => Promise<string>;
    },
    signOut: vi.fn(async () => {
      sdk.auth.currentUser = null;
    }),
    authStateReady: vi.fn(async () => undefined),
  },
  recaptchaCtorError: null as unknown,
  sendSms: vi.fn(),
  getDoc: vi.fn(),
  setDoc: vi.fn(),
  loggerWarn: vi.fn(),
  loggerError: vi.fn(),
}));

vi.mock("@/core/config/firebase", () => ({ auth: sdk.auth, db: {}, app: {} }));
vi.mock("firebase/auth", () => ({
  getAuth: () => sdk.auth,
  onAuthStateChanged: () => () => undefined,
  signOut: sdk.auth.signOut,
  RecaptchaVerifier: class {
    constructor() {
      if (sdk.recaptchaCtorError) throw sdk.recaptchaCtorError;
    }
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
  logger: {
    warn: sdk.loggerWarn,
    error: sdk.loggerError,
    info: vi.fn(),
    debug: vi.fn(),
  },
}));

import { authService } from "./authService";
import {
  __resetAuthBindingsForTests,
  __setRecaptchaFactoryForTests,
  bindHost,
} from "@/features/auth/state/authBinding";
import { GENERIC_ERROR_MESSAGE, userMessageFor } from "@/core/errors/userMessages";

const SENSITIVE_PHONE = "+919876543210";
const SENSITIVE_TOKEN = "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.secret";

const elements: HTMLElement[] = [];

function mountHost(flow: "login" | "otp" | "checkout", id: string) {
  const el = document.createElement("div");
  el.id = id;
  el.dataset.recaptchaFlow = flow;
  document.body.append(el);
  elements.push(el);
  const res = bindHost(flow, id, el);
  if (!res.ok) throw new Error(`bind failed: ${res.code}`);
}

beforeEach(() => {
  sdk.auth.currentUser = null;
  sdk.recaptchaCtorError = null;
  sdk.sendSms.mockReset();
  sdk.getDoc.mockReset();
  sdk.setDoc.mockReset();
  sdk.loggerWarn.mockReset();
  sdk.loggerError.mockReset();
  __resetAuthBindingsForTests();
  __setRecaptchaFactoryForTests(
    () =>
      ({
        clear: vi.fn(),
        render: vi.fn(async () => 0),
        verify: vi.fn(async () => "ok"),
      }) as unknown as RecaptchaVerifier,
  );
  authService.cancelChallenge();
  authService.clearRecaptcha();
});

afterEach(() => {
  authService.cancelChallenge();
  __resetAuthBindingsForTests();
  __setRecaptchaFactoryForTests(null);
  for (const el of elements.splice(0)) el.remove();
  vi.restoreAllMocks();
});

describe("authService error sanitization", () => {
  it("refresh() returns sanitized copy and AUTH_REFRESH_FAILED code when no user exists", async () => {
    const res = await authService.refresh("stale-token");
    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error.code).toBe("AUTH_REFRESH_FAILED");
    expect(res.error.message).toBe(userMessageFor("AUTH_REFRESH_FAILED"));
    expect(res.error.message.toLowerCase()).not.toContain("firebase");
  });

  it("refresh() strips raw error.message containing PII/tokens and logs only allowlisted code", async () => {
    sdk.auth.currentUser = {
      uid: "u_1",
      refreshToken: "ref_1",
      getIdToken: vi.fn(async () => {
        throw Object.assign(
          new Error(`Firebase: internal error for ${SENSITIVE_PHONE} token=${SENSITIVE_TOKEN}`),
          { code: "auth/internal-error" },
        );
      }),
    };

    const res = await authService.refresh("ref_1");
    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error.code).toBe("AUTH_REFRESH_FAILED");
    expect(res.error.message).toBe(userMessageFor("AUTH_REFRESH_FAILED"));
    expect(res.error.message).not.toContain(SENSITIVE_PHONE);
    expect(res.error.message).not.toContain(SENSITIVE_TOKEN);
    expect(res.error.message).not.toBe(GENERIC_ERROR_MESSAGE);

    expect(sdk.loggerWarn).toHaveBeenCalledWith("auth.token_read_failed", {
      code: "auth/internal-error",
    });
    const logged = JSON.stringify(sdk.loggerWarn.mock.calls);
    expect(logged).not.toContain(SENSITIVE_PHONE);
    expect(logged).not.toContain(SENSITIVE_TOKEN);
  });

  it("refresh() handles null/non-Error rejections without throwing", async () => {
    sdk.auth.currentUser = {
      uid: "u_2",
      refreshToken: "ref_2",
      getIdToken: vi.fn(async () => {
        throw null;
      }),
    };

    const res = await authService.refresh("ref_2");
    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error.code).toBe("AUTH_REFRESH_FAILED");
    expect(res.error.message).toBe(userMessageFor("AUTH_REFRESH_FAILED"));
    expect(sdk.loggerWarn).toHaveBeenCalledWith("auth.token_read_failed", { code: "unknown" });
  });

  it("initRecaptcha() logs only code via logger.warn and never calls console.error with raw error", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const el = document.createElement("div");
    el.id = "recaptcha-sanitize-test";
    document.body.append(el);
    elements.push(el);
    sdk.recaptchaCtorError = Object.assign(
      new Error(`Recaptcha init leaked ${SENSITIVE_PHONE} ${SENSITIVE_TOKEN}`),
      { code: "auth/internal-error" },
    );

    authService.initRecaptcha("recaptcha-sanitize-test");

    expect(consoleErrorSpy).not.toHaveBeenCalled();
    expect(sdk.loggerWarn).toHaveBeenCalledWith("auth.recaptcha_render_failed", {
      code: "auth/internal-error",
    });
    expect(JSON.stringify(sdk.loggerWarn.mock.calls)).not.toContain(SENSITIVE_PHONE);
  });

  it("verifyOtp() logs Firestore sync failure via logger.warn without raw dbError dump", async () => {
    const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    mountHost("checkout", "recaptcha-checkout-sync");
    sdk.getDoc.mockRejectedValueOnce(
      Object.assign(new Error(`PERMISSION_DENIED for ${SENSITIVE_PHONE}`), {
        code: "permission-denied",
      }),
    );
    const user = {
      uid: "u_sync",
      refreshToken: "ref_sync",
      phoneNumber: SENSITIVE_PHONE,
      getIdToken: async () => "id_sync",
    };
    sdk.sendSms.mockResolvedValueOnce({
      confirm: vi.fn(async () => ({ user })),
    } as unknown as ConfirmationResult);

    const req = await authService.requestOtp("9876543210", "sms", undefined, "checkout");
    expect(req.success).toBe(true);
    if (!req.success || !req.data.handle) return;

    const ver = await authService.verifyOtp(req.data.handle, "123456", "checkout");
    expect(ver.success).toBe(true);
    expect(consoleWarnSpy).not.toHaveBeenCalled();
    expect(sdk.loggerWarn).toHaveBeenCalledWith("auth.profile_refresh_failed", {
      code: "permission-denied",
    });
    expect(JSON.stringify(sdk.loggerWarn.mock.calls)).not.toContain(SENSITIVE_PHONE);
  });
});
