/**
 * The checkout sheet owns ONE invisible reCAPTCHA host for its whole lifetime.
 *
 * Regression: the host lived inside the phone-step form, so moving to the OTP
 * step unmounted it (releaseHost). "Resend code" then called requestOtp with no
 * bound verifier and failed with RECAPTCHA_UNAVAILABLE. These tests drive the
 * real RecaptchaHost + authBinding (with the SDK factory faked) and assert the
 * verifier is still bound when the resend runs, with no duplicate host.
 *
 * @vitest-environment jsdom
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RecaptchaVerifier } from "firebase/auth";
import {
  __resetAuthBindingsForTests,
  __setRecaptchaFactoryForTests,
  isFlowMounted,
} from "@/features/auth/state/authBinding";
import { QuickAuthSheet } from "./QuickAuthSheet";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const auth = vi.hoisted(() => ({ requestOtp: vi.fn(), verifyOtp: vi.fn(), resendOtp: vi.fn() }));

vi.mock("@/features/auth/state/authStore", () => ({
  useAuthStore: (selector: (s: Record<string, unknown>) => unknown) => selector(auth),
}));
vi.mock("@/core/services/haptics", () => ({
  HapticService: { impact: vi.fn(), selection: vi.fn(), notification: vi.fn() },
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

// Motion's spring work is irrelevant here and jsdom cannot run it.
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

/** Hosts the sheet with an external toggle so close/reopen is observable. */
function Harness() {
  const [open, setOpen] = React.useState(true);
  return (
    <div>
      <button id="toggle-sheet" type="button" onClick={() => setOpen((value) => !value)}>
        {open ? "close" : "open"}
      </button>
      <QuickAuthSheet isOpen={open} onClose={() => setOpen(false)} onSuccess={() => {}} />
    </div>
  );
}

const roots: Array<{ root: Root; container: HTMLDivElement }> = [];
let factoryCalls = 0;
let mountedAtRequest: boolean[] = [];

async function mount(ui: React.ReactElement) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push({ root, container });
  await act(async () => root.render(ui));
}

function hosts(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>('[data-recaptcha-flow="checkout"]'));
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

async function openToOtpStep() {
  await mount(<Harness />);
  await typeInto(document.getElementById("checkout-phone") as HTMLInputElement, "9876543210");
  await act(async () => button(/Get Verification Code/).click());
  expect(document.getElementById("checkout-otp"), "OTP step is showing").not.toBeNull();
}

beforeEach(() => {
  __resetAuthBindingsForTests();
  factoryCalls = 0;
  mountedAtRequest = [];
  __setRecaptchaFactoryForTests(() => {
    factoryCalls += 1;
    return {
      clear: vi.fn(),
      render: vi.fn(async () => 0),
    } as unknown as RecaptchaVerifier;
  });
  // The mock records whether a verifier was bound at the moment the store
  // action ran, i.e. exactly what authService.verifierForFlow would acquire.
  auth.requestOtp.mockImplementation(async () => {
    mountedAtRequest.push(isFlowMounted("checkout"));
    return { ok: true };
  });
  auth.resendOtp.mockImplementation(async (flow: string) =>
    auth.requestOtp("+919876543210", "sms", undefined, flow),
  );
  auth.verifyOtp.mockResolvedValue({ ok: true });
  vi.useFakeTimers();
});

afterEach(async () => {
  for (const { root, container } of roots.splice(0)) {
    await act(async () => root.unmount());
    container.remove();
  }
  __resetAuthBindingsForTests();
  __setRecaptchaFactoryForTests(null);
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("QuickAuthSheet reCAPTCHA host lifetime", () => {
  it("keeps exactly one checkout host mounted when the sheet moves to the OTP step", async () => {
    await openToOtpStep();

    expect(hosts()).toHaveLength(1);
    expect(factoryCalls).toBe(1);
    expect(isFlowMounted("checkout")).toBe(true);
  });

  it("Resend code runs requestOtp while the verifier is still bound", async () => {
    await openToOtpStep();
    expect(auth.requestOtp).toHaveBeenCalledTimes(1);

    // Countdown finishes, the resend button enables, and the resend must find
    // the same binding instead of RECAPTCHA_NOT_BOUND. One act per tick: the
    // next second's timer is scheduled by the effect after each re-render.
    for (let second = 0; second < 30; second += 1) {
      await act(async () => {
        vi.advanceTimersByTime(1000);
      });
    }
    const resend = button("Resend code");
    expect(resend.disabled).toBe(false);
    await act(async () => resend.click());

    expect(auth.resendOtp).toHaveBeenCalledWith("checkout");
    expect(auth.requestOtp).toHaveBeenCalledTimes(2);
    expect(mountedAtRequest).toEqual([true, true]);
    expect(hosts()).toHaveLength(1);
  });

  it("Change Number and a second send reuse the one host (no rebind)", async () => {
    await openToOtpStep();

    await act(async () => button("Change Number").click());
    expect(hosts()).toHaveLength(1);
    expect(factoryCalls).toBe(1);

    await act(async () => button(/Get Verification Code/).click());
    expect(hosts()).toHaveLength(1);
    expect(factoryCalls).toBe(1);
    expect(mountedAtRequest).toEqual([true, true]);
  });

  it("releases the host when the sheet closes and binds once on reopen", async () => {
    await mount(<Harness />);
    expect(hosts()).toHaveLength(1);

    await act(async () => (document.getElementById("toggle-sheet") as HTMLButtonElement).click());
    expect(hosts()).toHaveLength(0);
    expect(isFlowMounted("checkout")).toBe(false);

    await act(async () => (document.getElementById("toggle-sheet") as HTMLButtonElement).click());
    expect(hosts()).toHaveLength(1);
    expect(factoryCalls).toBe(2);
  });
});
