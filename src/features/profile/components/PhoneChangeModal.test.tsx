/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import {
  PHONE_IN_USE_MESSAGE,
  type PhoneOtpChangeServiceApi,
} from "@/features/profile/services/phoneOtpChangeService";
import { PhoneChangeModal } from "./PhoneChangeModal";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const NEW_E164 = "+919876543210";
const CURRENT_PHONE = "9800000001";

type StubService = {
  [K in keyof PhoneOtpChangeServiceApi]: Mock<PhoneOtpChangeServiceApi[K]>;
};

function makeStubService(): StubService {
  return {
    startNewPhoneOtp: vi.fn<PhoneOtpChangeServiceApi["startNewPhoneOtp"]>(
      async (input: string) => ({
        status: "otp_sent",
        phoneE164: input.startsWith("+") ? input : `+91${input}`,
      }),
    ),
    verifyOtpAndUpdatePhone: vi.fn<PhoneOtpChangeServiceApi["verifyOtpAndUpdatePhone"]>(
      async () => ({
        status: "completed",
        phoneE164: NEW_E164,
      }),
    ),
    resendNewPhoneOtp: vi.fn<PhoneOtpChangeServiceApi["resendNewPhoneOtp"]>(async () => ({
      status: "otp_sent",
      phoneE164: NEW_E164,
    })),
    cancel: vi.fn<PhoneOtpChangeServiceApi["cancel"]>(),
  };
}

let host: HTMLDivElement | null = null;
let root: Root | null = null;

beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  host?.remove();
  document.querySelectorAll('[role="dialog"]').forEach((el) => el.parentElement?.remove());
  root = null;
  host = null;
  vi.useRealTimers();
});

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function dialog(): HTMLElement {
  return document.body.querySelector<HTMLElement>('[role="dialog"]')!;
}

function buttonByText(text: string): HTMLButtonElement {
  const buttons = Array.from(dialog().querySelectorAll("button"));
  const found = buttons.find((b) => b.textContent?.trim() === text);
  if (!found)
    throw new Error(`Button not found: ${text}; have ${buttons.map((b) => b.textContent)}`);
  return found;
}

async function renderModal(props: {
  service: StubService;
  onClose?: () => void;
  onSuccess?: (phone: string) => void;
  isOpen?: boolean;
}) {
  const onClose = props.onClose ?? vi.fn();
  const onSuccess = props.onSuccess ?? vi.fn();
  await act(async () => {
    root?.render(
      <PhoneChangeModal
        isOpen={props.isOpen ?? true}
        currentPhone={CURRENT_PHONE}
        onClose={onClose}
        onSuccess={onSuccess}
        service={props.service}
      />,
    );
  });
  return { onClose, onSuccess };
}

describe("PhoneChangeModal flow", () => {
  it("step 1 → step 2 → verify → onSuccess and closes with verifier cleanup", async () => {
    const service = makeStubService();
    const { onClose, onSuccess } = await renderModal({ service });

    expect(dialog().getAttribute("aria-modal")).toBe("true");
    const recaptchaHost = document.getElementById("phone-change-recaptcha-container");
    expect(recaptchaHost).not.toBeNull();
    expect(dialog().contains(recaptchaHost)).toBe(true);

    await act(async () => {
      setInputValue(
        document.getElementById("phone-change-new-phone") as HTMLInputElement,
        "9876543210",
      );
    });
    await act(async () => {
      buttonByText("Send OTP").click();
    });

    expect(service.startNewPhoneOtp).toHaveBeenCalledWith("+919876543210");
    const otpInput = document.getElementById("phone-change-otp-input") as HTMLInputElement;
    expect(otpInput).not.toBeNull();
    expect(dialog().textContent).toContain("+91 9876543210");

    await act(async () => {
      setInputValue(otpInput, "123456");
    });
    await act(async () => {
      buttonByText("Verify & update").click();
    });

    expect(service.verifyOtpAndUpdatePhone).toHaveBeenCalledWith("123456");
    expect(onSuccess).toHaveBeenCalledWith(NEW_E164);
    expect(onClose).toHaveBeenCalled();
    expect(service.cancel).toHaveBeenCalled();

    await act(async () => root?.unmount());
    root = null;
    expect(service.cancel).toHaveBeenCalled();
  });

  it("blocks invalid 10-digit format and unchanged number before calling startNewPhoneOtp", async () => {
    const service = makeStubService();
    await renderModal({ service });

    await act(async () => {
      setInputValue(document.getElementById("phone-change-new-phone") as HTMLInputElement, "12345");
    });
    await act(async () => {
      buttonByText("Send OTP").click();
    });
    expect(dialog().querySelector('[role="alert"]')?.textContent).toContain(
      "Enter a valid 10-digit mobile number.",
    );
    expect(service.startNewPhoneOtp).not.toHaveBeenCalled();

    await act(async () => {
      setInputValue(
        document.getElementById("phone-change-new-phone") as HTMLInputElement,
        CURRENT_PHONE,
      );
    });
    await act(async () => {
      buttonByText("Send OTP").click();
    });
    expect(dialog().querySelector('[role="alert"]')?.textContent).toContain(
      "That phone number is already linked to your account.",
    );
    expect(service.startNewPhoneOtp).not.toHaveBeenCalled();
  });

  it("shows role=alert friendly error when verify fails with phone already linked", async () => {
    const service = makeStubService();
    service.verifyOtpAndUpdatePhone.mockResolvedValueOnce({
      status: "error",
      code: "PHONE_NUMBER_IN_USE",
      message: PHONE_IN_USE_MESSAGE,
      retryable: false,
    });
    const { onClose, onSuccess } = await renderModal({ service });

    await act(async () => {
      setInputValue(
        document.getElementById("phone-change-new-phone") as HTMLInputElement,
        "9876543210",
      );
    });
    await act(async () => {
      buttonByText("Send OTP").click();
    });
    await act(async () => {
      setInputValue(
        document.getElementById("phone-change-otp-input") as HTMLInputElement,
        "123456",
      );
    });
    await act(async () => {
      buttonByText("Verify & update").click();
    });

    expect(dialog().querySelector('[role="alert"]')?.textContent).toContain(PHONE_IN_USE_MESSAGE);
    expect(onSuccess).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("Resend button runs a 30s cooldown timer and re-enables for resend", async () => {
    vi.useFakeTimers();
    const service = makeStubService();
    await renderModal({ service });

    await act(async () => {
      setInputValue(
        document.getElementById("phone-change-new-phone") as HTMLInputElement,
        "9876543210",
      );
    });
    await act(async () => {
      buttonByText("Send OTP").click();
    });

    const resendButton = () => buttonByText("Resend code in 30s");
    expect(resendButton().disabled).toBe(true);

    await act(async () => {
      vi.advanceTimersByTime(30_000);
    });
    const readyButton = buttonByText("Resend code");
    expect(readyButton.disabled).toBe(false);

    await act(async () => {
      readyButton.click();
    });
    expect(service.resendNewPhoneOtp).toHaveBeenCalledTimes(1);
    expect(buttonByText("Resend code in 30s").disabled).toBe(true);
  });

  it("Cancel button and Escape both cancel the service (clear verifier) and close", async () => {
    const service = makeStubService();
    const { onClose } = await renderModal({ service });
    service.cancel.mockClear();

    await act(async () => {
      buttonByText("Cancel").click();
    });
    expect(service.cancel).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);

    // Escape via shared dialog a11y listener (document capture phase).
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(service.cancel).toHaveBeenCalledTimes(2);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("reauth sub-step → fresh new-number OTP keeps the SAME recaptcha DOM host mounted", async () => {
    const service = makeStubService();
    service.verifyOtpAndUpdatePhone
      .mockResolvedValueOnce({
        status: "reauth_required",
        phoneE164: NEW_E164,
        currentPhoneE164: "+919800000001",
        message: "For your security, enter the code sent to your current number first.",
      })
      .mockResolvedValueOnce({
        status: "new_otp_resent",
        phoneE164: NEW_E164,
        message: "Identity confirmed. Enter the new code sent to your new number.",
      })
      .mockResolvedValueOnce({ status: "completed", phoneE164: NEW_E164 });

    const { onSuccess } = await renderModal({ service });
    const hostNode = document.getElementById("phone-change-recaptcha-container");

    await act(async () => {
      setInputValue(
        document.getElementById("phone-change-new-phone") as HTMLInputElement,
        "9876543210",
      );
    });
    await act(async () => {
      buttonByText("Send OTP").click();
    });
    await act(async () => {
      setInputValue(
        document.getElementById("phone-change-otp-input") as HTMLInputElement,
        "111111",
      );
    });
    await act(async () => {
      buttonByText("Verify & update").click();
    });

    expect(dialog().textContent).toContain("current number");
    expect(buttonByText("Back")).toBeDefined();
    expect(document.getElementById("phone-change-recaptcha-container")).toBe(hostNode);

    await act(async () => {
      setInputValue(
        document.getElementById("phone-change-otp-input") as HTMLInputElement,
        "222222",
      );
    });
    await act(async () => {
      buttonByText("Confirm current number").click();
    });

    expect(service.verifyOtpAndUpdatePhone).toHaveBeenLastCalledWith("222222");
    expect(dialog().textContent).toContain("Identity confirmed");
    expect(document.getElementById("phone-change-recaptcha-container")).toBe(hostNode);

    await act(async () => {
      setInputValue(
        document.getElementById("phone-change-otp-input") as HTMLInputElement,
        "333333",
      );
    });
    await act(async () => {
      buttonByText("Verify & update").click();
    });
    expect(onSuccess).toHaveBeenCalledWith(NEW_E164);
  });
});
