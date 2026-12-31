/**
 * P-54 challenge-handle ownership tests for QuickAuthSheet.
 *
 * Verifies that checkout:
 * - resumes only an active `checkout` challenge on open (never `login` / `otp`)
 * - verifies against its active checkout handle instead of an unscoped otp
 * - refuses verification when no `checkout` handle is active (e.g. only `login` exists)
 * - suppresses `onSuccess` / `onClose` / toast when `intentEpoch` moved mid-verify
 * - calls the store's cooldown-enforcing `resendOtp("checkout")` on resend
 * - clears the active handle and calls `changePhone` on "Change Number"
 *
 * @vitest-environment jsdom
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authAttempts } from "@/features/auth/state/authAttempts";
import { QuickAuthSheet } from "./QuickAuthSheet";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

type ChallengeLike = {
  otpToken: string;
  handle?: string;
  flow?: "login" | "otp" | "checkout";
  intentEpoch?: number;
  phone: string;
  requestedAt: number;
  resendAfterSec: number;
};

const mocks = vi.hoisted(() => ({
  requestOtp: vi.fn(),
  verifyOtp: vi.fn(),
  resendOtp: vi.fn(),
  changePhone: vi.fn(),
  resumeChallenge: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  challenge: null as ChallengeLike | null,
}));

vi.mock("@/features/auth/state/authStore", () => ({
  useAuthStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({
      requestOtp: mocks.requestOtp,
      verifyOtp: mocks.verifyOtp,
      resendOtp: mocks.resendOtp,
      changePhone: mocks.changePhone,
      challenge: mocks.challenge,
    }),
}));

vi.mock("@/features/auth/services/authService", () => ({
  authService: {
    resumeChallenge: mocks.resumeChallenge,
    requestOtp: vi.fn(),
    verifyOtp: vi.fn(),
    refresh: vi.fn(),
    logout: vi.fn(),
  },
}));

vi.mock("@/features/auth/components/RecaptchaHost", () => ({
  RecaptchaHost: ({ flow }: { flow: string }) => <div data-recaptcha-flow={flow} />,
}));

vi.mock("@/core/services/haptics", () => ({
  HapticService: { impact: vi.fn(), selection: vi.fn(), notification: vi.fn() },
}));

vi.mock("sonner", () => ({
  toast: { success: mocks.toastSuccess, error: mocks.toastError },
}));

vi.mock("motion/react", async () => {
  const { createElement, forwardRef, Fragment } = await import("react");
  const MOTION_ONLY = new Set([
    "initial",
    "animate",
    "exit",
    "transition",
    "variants",
    "whileHover",
    "whileTap",
    "whileFocus",
    "layout",
  ]);
  const MotionDiv = forwardRef<HTMLDivElement, Record<string, unknown>>((props, ref) => {
    const domProps = Object.fromEntries(
      Object.entries(props).filter(([key]) => !MOTION_ONLY.has(key)),
    );
    return createElement("div", { ...domProps, ref });
  });
  MotionDiv.displayName = "MotionDiv";
  return {
    motion: { div: MotionDiv },
    AnimatePresence: ({ children }: { children?: React.ReactNode }) =>
      createElement(Fragment, null, children),
  };
});

const roots: Array<{ root: Root; container: HTMLDivElement }> = [];

async function mount(ui: React.ReactElement) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push({ root, container });
  await act(async () => root.render(ui));
}

function button(text: string | RegExp): HTMLButtonElement {
  const found = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
    (candidate) =>
      text instanceof RegExp
        ? text.test(candidate.textContent ?? "")
        : (candidate.textContent ?? "").trim() === text,
  );
  if (!found) throw new Error(`button not found: ${String(text)}`);
  return found;
}

async function typeInto(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function submitForm(selector: string) {
  const form = document.querySelector(selector)?.closest("form");
  if (!form) throw new Error(`form not found for: ${selector}`);
  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  authAttempts.__resetForTests();
  mocks.challenge = null;
  mocks.requestOtp.mockReset().mockResolvedValue({ ok: true });
  mocks.verifyOtp.mockReset().mockResolvedValue({ ok: true });
  mocks.resendOtp.mockReset().mockResolvedValue({ ok: true });
  mocks.changePhone.mockReset();
  mocks.resumeChallenge.mockReset().mockReturnValue(null);
  mocks.toastSuccess.mockReset();
  mocks.toastError.mockReset();
});

afterEach(async () => {
  for (const { root, container } of roots.splice(0)) {
    await act(async () => root.unmount());
    container.remove();
  }
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("QuickAuthSheet P-54 challenge-handle flow", () => {
  it("resumes an active checkout challenge on open and verifies with (checkout, handle, otp)", async () => {
    const epoch = authAttempts.getIntentEpoch();
    mocks.challenge = {
      otpToken: "+919876543210",
      handle: "handle_checkout_1",
      flow: "checkout",
      intentEpoch: epoch,
      phone: "+919876543210",
      requestedAt: Date.now() - 60_000,
      resendAfterSec: 60,
    };
    mocks.resumeChallenge.mockImplementation((flow: string) =>
      flow === "checkout"
        ? { handle: "handle_checkout_1", flow: "checkout", phone: "+919876543210" }
        : null,
    );

    const onSuccess = vi.fn();
    const onClose = vi.fn();
    await mount(<QuickAuthSheet isOpen onClose={onClose} onSuccess={onSuccess} />);

    expect(mocks.resumeChallenge).toHaveBeenCalledWith("checkout");
    const otpInput = document.getElementById("checkout-otp") as HTMLInputElement;
    expect(otpInput).not.toBeNull();

    await typeInto(otpInput, "123456");
    await submitForm("#checkout-otp");

    expect(mocks.verifyOtp).toHaveBeenCalledTimes(1);
    expect(mocks.verifyOtp).toHaveBeenCalledWith("checkout", "handle_checkout_1", "123456");
    expect(mocks.toastSuccess).toHaveBeenCalledWith("Verified successfully!");
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("ignores a challenge owned by another flow (login) when opening", async () => {
    mocks.challenge = {
      otpToken: "+919876543210",
      handle: "handle_login_only",
      flow: "login",
      intentEpoch: authAttempts.getIntentEpoch(),
      phone: "+919876543210",
      requestedAt: Date.now(),
      resendAfterSec: 60,
    };
    mocks.resumeChallenge.mockReturnValue(null);

    await mount(<QuickAuthSheet isOpen onClose={vi.fn()} onSuccess={vi.fn()} />);

    expect(mocks.resumeChallenge).toHaveBeenCalledWith("checkout");
    expect(document.getElementById("checkout-phone")).not.toBeNull();
    expect(document.getElementById("checkout-otp")).toBeNull();
  });

  it("refuses to verify if the checkout handle disappears before submit", async () => {
    await mount(<QuickAuthSheet isOpen onClose={vi.fn()} onSuccess={vi.fn()} />);
    await typeInto(document.getElementById("checkout-phone") as HTMLInputElement, "9876543210");
    await act(async () => button(/Get Verification Code/).click());

    // Simulate another flow replacing the challenge after the sheet moved to OTP step.
    mocks.challenge = {
      otpToken: "+919999999999",
      handle: "handle_login_hijack",
      flow: "login",
      intentEpoch: authAttempts.getIntentEpoch(),
      phone: "+919999999999",
      requestedAt: Date.now(),
      resendAfterSec: 60,
    };
    mocks.resumeChallenge.mockReturnValue(null);

    await typeInto(document.getElementById("checkout-otp") as HTMLInputElement, "654321");
    await submitForm("#checkout-otp");

    expect(mocks.verifyOtp).not.toHaveBeenCalled();
    expect(mocks.toastError).toHaveBeenCalledWith(
      "No active verification session found. Please request a new code.",
    );
    expect(document.getElementById("checkout-phone")).not.toBeNull();
  });

  it("suppresses onSuccess/onClose/toast when intentEpoch moves during verify", async () => {
    const epoch = authAttempts.getIntentEpoch();
    mocks.challenge = {
      otpToken: "+919876543210",
      handle: "handle_checkout_race",
      flow: "checkout",
      intentEpoch: epoch,
      phone: "+919876543210",
      requestedAt: Date.now() - 60_000,
      resendAfterSec: 60,
    };
    mocks.resumeChallenge.mockReturnValue({
      handle: "handle_checkout_race",
      flow: "checkout",
      phone: "+919876543210",
    });
    mocks.verifyOtp.mockImplementationOnce(async () => {
      authAttempts.invalidateAuthAttempts("logout");
      return { ok: true };
    });

    const onSuccess = vi.fn();
    const onClose = vi.fn();
    await mount(<QuickAuthSheet isOpen onClose={onClose} onSuccess={onSuccess} />);
    await typeInto(document.getElementById("checkout-otp") as HTMLInputElement, "123456");
    await submitForm("#checkout-otp");

    expect(mocks.verifyOtp).toHaveBeenCalledWith("checkout", "handle_checkout_race", "123456");
    expect(onSuccess).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
  });

  it("calls resendOtp('checkout') on Resend and changePhone() on Change Number", async () => {
    const epoch = authAttempts.getIntentEpoch();
    mocks.challenge = {
      otpToken: "+919876543210",
      handle: "handle_checkout_resend",
      flow: "checkout",
      intentEpoch: epoch,
      phone: "+919876543210",
      requestedAt: Date.now() - 61_000,
      resendAfterSec: 60,
    };
    mocks.resumeChallenge.mockReturnValue({
      handle: "handle_checkout_resend",
      flow: "checkout",
      phone: "+919876543210",
    });

    await mount(<QuickAuthSheet isOpen onClose={vi.fn()} onSuccess={vi.fn()} />);

    const resend = button("Resend code");
    expect(resend.disabled).toBe(false);
    await act(async () => resend.click());

    expect(mocks.resendOtp).toHaveBeenCalledTimes(1);
    expect(mocks.resendOtp).toHaveBeenCalledWith("checkout");
    expect(mocks.requestOtp).not.toHaveBeenCalled();

    await act(async () => button("Change Number").click());
    expect(mocks.changePhone).toHaveBeenCalledTimes(1);
    expect(document.getElementById("checkout-phone")).not.toBeNull();
  });
});
