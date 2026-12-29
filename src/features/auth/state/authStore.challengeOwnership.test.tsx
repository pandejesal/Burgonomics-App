/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConfirmationResult, RecaptchaVerifier } from "firebase/auth";

/**
 * P-54 integration: authStore + authService + auth.otp.tsx share attempt-scoped
 * handles and the `authAttempts` intentEpoch instead of a module-global
 * ConfirmationResult. `pendingUnlink` / pre-unlink invalidation order is pinned.
 */

const boundary = vi.hoisted(() => ({
  navigate: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  unlink: vi.fn(async () => "ok"),
  sendSms: vi.fn(),
  auth: {
    currentUser: null as null | { uid: string; refreshToken: string },
    signOut: vi.fn(async () => {
      boundary.auth.currentUser = null;
    }),
    authStateReady: vi.fn(async () => undefined),
  },
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: { component: React.ComponentType }) => ({
    options,
    useSearch: () => ({}),
  }),
  useNavigate: () => boundary.navigate,
  useRouterState: () => ({ location: { pathname: "/auth/otp", search: {} } }),
  useRouter: () => ({ navigate: boundary.navigate }),
  Link: ({ to, children }: React.PropsWithChildren<{ to: string }>) => <a href={to}>{children}</a>,
}));
vi.mock("@/features/auth/hooks/useAuthGuard", () => ({ useGuestOnly: () => undefined }));
vi.mock("@/shared/components/feedback/AppToaster", () => ({
  toast: { success: boundary.toastSuccess, error: boundary.toastError },
}));
vi.mock("@/shared/layouts/AppShell", () => ({
  AppShell: ({ children }: React.PropsWithChildren) => <>{children}</>,
}));
vi.mock("@/core/config/firebase", () => ({ auth: boundary.auth, db: {}, app: {} }));
vi.mock("firebase/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("firebase/auth")>();
  return { ...actual, signInWithPhoneNumber: boundary.sendSms, signOut: boundary.auth.signOut };
});
vi.mock("firebase/firestore", () => ({
  doc: (_db: unknown, _collection: string, id: string) => ({ id }),
  getDoc: vi.fn(async () => ({ exists: () => true, data: () => ({ fullName: "Customer" }) })),
  setDoc: vi.fn(async () => undefined),
}));
vi.mock("@/features/notifications/services/notificationsService", () => ({
  notificationsService: {
    linkUserToDeviceToken: vi.fn(async () => ({ success: true, data: null })),
    unlinkUserFromDeviceToken: boundary.unlink,
  },
}));
vi.mock("@/shared/platform/pushNotifications", () => ({
  getCachedDeviceToken: () => null,
  clearCachedDeviceToken: vi.fn(),
}));

import { Route } from "@/routes/auth.otp";
import {
  currentAuthIntentEpoch,
  isAuthIntentEpochCurrent,
  useAuthStore,
} from "@/features/auth/state/authStore";
import { authService } from "@/features/auth/services/authService";
import { authAttempts } from "@/features/auth/state/authAttempts";
import {
  __resetAuthBindingsForTests,
  __setRecaptchaFactoryForTests,
  bindHost,
} from "@/features/auth/state/authBinding";
import { profileRepository } from "@/features/profile/repositories/ProfileRepository";
import { secureStorage, SECURE_KEYS } from "@/core/storage/secureStorage";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const OtpScreen = Route.options.component as React.ComponentType;
const originalVerifyOtp = useAuthStore.getState().verifyOtp;

const PHONE_A = "9825011111";
const PHONE_B = "9825022222";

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
    getIdToken: vi.fn(async () => `token_${refreshToken}`),
  };
}

const boundElements: HTMLElement[] = [];

function bindFlow(flow: "login" | "otp", name: string) {
  const el = document.createElement("div");
  el.id = `recaptcha-host_${name}`;
  el.dataset.recaptchaFlow = flow;
  document.body.append(el);
  boundElements.push(el);
  const res = bindHost(flow, `host_${name}`, el);
  if (!res.ok) throw new Error(`bind failed: ${res.code}`);
  return el;
}

function resetStoreState() {
  useAuthStore.setState({
    status: "unauthenticated",
    user: null,
    accessToken: null,
    refreshToken: null,
    challenge: null,
    isBootstrapped: true,
    error: null,
    verifyOtp: originalVerifyOtp,
  });
}

beforeEach(async () => {
  __resetAuthBindingsForTests();
  __setRecaptchaFactoryForTests(
    () =>
      ({
        clear: vi.fn(),
        render: vi.fn(async () => 0),
        verify: vi.fn(async () => "verified-token"),
      }) as unknown as RecaptchaVerifier,
  );
  resetStoreState();
  authService.cancelChallenge();
  boundary.auth.currentUser = null;
  boundary.auth.signOut.mockClear();
  boundary.sendSms.mockReset();
  boundary.unlink.mockClear();
  boundary.unlink.mockResolvedValue("ok");
  boundary.navigate.mockClear();
  boundary.toastSuccess.mockClear();
  boundary.toastError.mockClear();
  vi.spyOn(profileRepository, "refresh").mockResolvedValue({ success: true, data: null } as never);
  vi.spyOn(profileRepository, "clearCache").mockImplementation(() => undefined);
  vi.spyOn(authService, "initRecaptcha").mockImplementation(() => undefined);
  vi.spyOn(authService, "clearRecaptcha").mockImplementation(() => undefined);
  await Promise.all([
    secureStorage.remove(SECURE_KEYS.ACCESS_TOKEN),
    secureStorage.remove(SECURE_KEYS.REFRESH_TOKEN),
    secureStorage.remove(SECURE_KEYS.USER),
  ]);
});

afterEach(async () => {
  resetStoreState();
  authService.cancelChallenge();
  __resetAuthBindingsForTests();
  __setRecaptchaFactoryForTests(null);
  for (const el of boundElements.splice(0)) el.remove();
  vi.restoreAllMocks();
});

describe("authStore attempt-scoped handle and intentEpoch fences", () => {
  it("stores an opaque handle + flow + intentEpoch and a phone B request fences phone A's in-flight verify", async () => {
    bindFlow("login", "store_login");
    const confirmA = deferred<{ user: ReturnType<typeof makeUser> }>();
    const confirmSpyA = vi.fn(() => confirmA.promise);
    const confirmSpyB = vi.fn(async () => ({
      user: makeUser("uid_b", "ref_b", `+91${PHONE_B}`),
    }));
    boundary.sendSms
      .mockResolvedValueOnce({ confirm: confirmSpyA } as unknown as ConfirmationResult)
      .mockResolvedValueOnce({ confirm: confirmSpyB } as unknown as ConfirmationResult);

    expect((await useAuthStore.getState().requestOtp(PHONE_A, "sms", undefined, "login")).ok).toBe(
      true,
    );
    const challengeA = useAuthStore.getState().challenge!;
    expect(challengeA.handle).toEqual(expect.any(String));
    expect(challengeA.handle).not.toBe(challengeA.otpToken);
    expect(challengeA.flow).toBe("login");
    expect(challengeA.intentEpoch).toBe(currentAuthIntentEpoch());

    // Wrong handle presented for the same challenge is refused without any confirm.
    const wrongHandle = await useAuthStore
      .getState()
      .verifyOtp("login", "not-challenge-A-handle", "123456");
    expect(wrongHandle.ok).toBe(false);
    expect(confirmSpyA).not.toHaveBeenCalled();

    const pendingA = useAuthStore.getState().verifyOtp("login", challengeA.handle!, "111111");
    await vi.waitFor(() => expect(confirmSpyA).toHaveBeenCalledTimes(1));

    // A second phone-number request invalidates intentEpoch while A confirms.
    expect((await useAuthStore.getState().requestOtp(PHONE_B, "sms", undefined, "login")).ok).toBe(
      true,
    );
    const challengeB = useAuthStore.getState().challenge!;
    expect(challengeB.handle).not.toBe(challengeA.handle);
    expect(isAuthIntentEpochCurrent(challengeA.intentEpoch!)).toBe(false);

    const userA = makeUser("uid_a", "ref_a", `+91${PHONE_A}`);
    boundary.auth.currentUser = userA;
    confirmA.resolve({ user: userA });

    expect((await pendingA).ok).toBe(false);
    const state = useAuthStore.getState();
    expect(state.status).toBe("otp_sent");
    expect(state.user).toBeNull();
    expect(state.challenge?.handle).toBe(challengeB.handle);
    expect(await secureStorage.get(SECURE_KEYS.ACCESS_TOKEN)).toBeNull();
  });

  it("bumps intentEpoch before the awaited device unlink and still signs out after it", async () => {
    const beforeEpoch = currentAuthIntentEpoch();
    const user = { id: "uid_signed", phone: "+919825011111" };
    useAuthStore.setState({
      status: "authenticated",
      user,
      accessToken: "access_signed",
      refreshToken: "refresh_signed",
      isBootstrapped: true,
    });
    const order: string[] = [];
    boundary.unlink.mockImplementationOnce(async () => {
      order.push("unlink");
      // Invalidation must already have happened synchronously before unlink.
      expect(currentAuthIntentEpoch()).toBeGreaterThan(beforeEpoch);
      return "ok";
    });
    boundary.auth.signOut.mockImplementationOnce(async () => {
      order.push("logout");
      boundary.auth.currentUser = null;
    });

    await useAuthStore.getState().logout();

    expect(order).toEqual(["unlink", "logout"]);
    expect(boundary.unlink).toHaveBeenCalledWith(user.id);
    expect(useAuthStore.getState().status).toBe("guest");
    expect(useAuthStore.getState().user).toBeNull();
  });
});

describe("/auth/otp adoption + redirect intentEpoch gate (P-54)", () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.append(host);
  });

  afterEach(async () => {
    if (root) await act(async () => root!.unmount());
    root = null;
    host.remove();
  });

  async function typeCode(code: string) {
    const inputs = host.querySelectorAll<HTMLInputElement>("input");
    expect(inputs.length).toBe(6);
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    for (let i = 0; i < code.length; i += 1) {
      await act(async () => {
        setter.call(inputs[i], code[i]!);
        inputs[i]!.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }
  }

  it("adopts the store challenge onto the otp flow and verifies only that handle", async () => {
    bindFlow("login", "screen_login");
    const confirm = vi.fn(async () => ({
      user: makeUser("uid_screen", "ref_screen", `+91${PHONE_A}`),
    }));
    boundary.sendSms.mockResolvedValueOnce({ confirm } as unknown as ConfirmationResult);

    await act(async () => {
      await useAuthStore.getState().requestOtp(PHONE_A, "sms", undefined, "login");
    });
    const issuedHandle = useAuthStore.getState().challenge!.handle!;
    expect(issuedHandle).toBeTruthy();

    root = createRoot(host);
    await act(async () => {
      root!.render(<OtpScreen />);
      await Promise.resolve();
    });

    // Route transfer adopted the login-issued handle onto the mounted otp flow.
    expect(useAuthStore.getState().challenge?.flow).toBe("otp");
    expect(authService.resumeChallenge("otp")?.handle).toBe(issuedHandle);

    await typeCode("123456");

    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(confirm).toHaveBeenCalledWith("123456");
    await vi.waitFor(() => expect(useAuthStore.getState().status).toBe("authenticated"));
    await vi.waitFor(() =>
      expect(boundary.navigate).toHaveBeenCalledWith({ to: "/home", replace: true }),
    );
  });

  it("does not toast or navigate when intentEpoch moved even if verify returned ok", async () => {
    useAuthStore.setState({
      status: "otp_sent",
      challenge: {
        otpToken: `+91${PHONE_A}`,
        handle: "handle_screen_stale",
        phone: PHONE_A,
        requestedAt: Date.now(),
        resendAfterSec: 60,
        deliveryMethod: "sms",
      },
    });
    // Simulate a race where the verify promise reports success after a logout /
    // newer attempt already bumped intentEpoch.
    let notifyVerify!: () => void;
    const verifyEntered = new Promise<void>((resolve) => {
      notifyVerify = resolve;
    });
    useAuthStore.setState({
      verifyOtp: (async () => {
        authAttempts.invalidateAuthAttempts("userReset");
        notifyVerify();
        return { ok: true };
      }) as typeof originalVerifyOtp,
    });

    root = createRoot(host);
    await act(async () => {
      root!.render(<OtpScreen />);
      await Promise.resolve();
    });
    await typeCode("654321");
    await verifyEntered;
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(boundary.toastSuccess).not.toHaveBeenCalled();
    expect(boundary.navigate).not.toHaveBeenCalled();
  });
});
