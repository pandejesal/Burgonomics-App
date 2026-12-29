import * as React from "react";
import { createPortal } from "react-dom";
import { X, ShieldCheck } from "lucide-react";
import { AppButton } from "@/shared/components/common/AppButton";
import { useDialogA11y } from "@/features/menu/utils/dialogA11y";
import {
  PHONE_CHANGE_RECAPTCHA_CONTAINER_ID,
  PHONE_OTP_RESEND_COOLDOWN_SEC,
  PhoneOtpChangeService,
  normalizePhoneChangeE164,
  type PhoneOtpChangeServiceApi,
  type PhoneOtpOutcome,
} from "@/features/profile/services/phoneOtpChangeService";

export interface PhoneChangeModalProps {
  isOpen: boolean;
  /** Current registered phone (E.164 or 10-digit) — displayed for context. */
  currentPhone?: string | null;
  onClose: () => void;
  onSuccess: (newPhoneE164: string) => void;
  /** Test seam: defaults to a real `PhoneOtpChangeService` with live Firebase adapter. */
  service?: PhoneOtpChangeServiceApi;
}

type ModalStep = "phone" | "otp" | "reauth" | "confirm_retry";

const TITLE_ID = "phone-change-modal-title";
const DESCRIPTION_ID = "phone-change-modal-description";
const ERROR_ID = "phone-change-modal-error";

function displayPhone(raw?: string | null): string {
  if (!raw) return "";
  const normalized = normalizePhoneChangeE164(raw);
  return normalized ? `+91 ${normalized.slice(3)}` : raw;
}

/**
 * Modal shell. The dialog body mounts only while `isOpen` is true, so each open
 * gets fresh state and closing/unmounting always runs verifier cleanup once.
 */
export function PhoneChangeModal(props: PhoneChangeModalProps) {
  if (!props.isOpen || typeof document === "undefined") return null;
  return (
    <PhoneChangeDialogBody
      currentPhone={props.currentPhone}
      onClose={props.onClose}
      onSuccess={props.onSuccess}
      service={props.service}
    />
  );
}

function PhoneChangeDialogBody({
  currentPhone,
  onClose,
  onSuccess,
  service,
}: Omit<PhoneChangeModalProps, "isOpen">) {
  const [ownedService] = React.useState<PhoneOtpChangeService>(() => new PhoneOtpChangeService());
  const activeService = service ?? ownedService;

  const [step, setStep] = React.useState<ModalStep>("phone");
  const [phoneInput, setPhoneInput] = React.useState("");
  const [targetPhoneE164, setTargetPhoneE164] = React.useState<string | null>(null);
  const [otp, setOtp] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [resendIn, setResendIn] = React.useState(0);
  const [resendDeadlineMs, setResendDeadlineMs] = React.useState(0);

  const dialogRef = React.useRef<HTMLDivElement | null>(null);
  const phoneInputRef = React.useRef<HTMLInputElement | null>(null);
  const otpInputRef = React.useRef<HTMLInputElement | null>(null);
  const mountedRef = React.useRef(true);

  // Unmount-only cleanup: clears any active reCAPTCHA verifier and invalidates
  // in-flight service callbacks.
  React.useEffect(() => {
    return () => {
      mountedRef.current = false;
      activeService.cancel();
    };
  }, [activeService]);

  const requestClose = React.useCallback(() => {
    if (busy) return;
    activeService.cancel();
    onClose();
  }, [activeService, busy, onClose]);

  useDialogA11y({
    open: true,
    onClose: requestClose,
    containerRef: dialogRef,
    initialFocusRef: phoneInputRef,
  });

  // Deadline-based countdown: survives background-tab throttling and fake timers
  // because the interval computes remaining time from Date.now(), never tick counts.
  React.useEffect(() => {
    if (resendDeadlineMs <= 0) return undefined;
    const timer = window.setInterval(() => {
      const left = Math.max(0, Math.ceil((resendDeadlineMs - Date.now()) / 1000));
      setResendIn(left);
      if (left <= 0) window.clearInterval(timer);
    }, 250);
    return () => window.clearInterval(timer);
  }, [resendDeadlineMs]);

  // Keep keyboard focus on the active step's input when the step changes.
  React.useEffect(() => {
    if (step === "phone") phoneInputRef.current?.focus({ preventScroll: true });
    else if (step === "otp" || step === "reauth")
      otpInputRef.current?.focus({ preventScroll: true });
  }, [step]);

  const startResendCooldown = () => {
    setResendDeadlineMs(Date.now() + PHONE_OTP_RESEND_COOLDOWN_SEC * 1000);
    setResendIn(PHONE_OTP_RESEND_COOLDOWN_SEC);
  };

  const applyOtpSendOutcome = (res: PhoneOtpOutcome): boolean => {
    if (res.status === "otp_sent") {
      setTargetPhoneE164(res.phoneE164);
      setStep("otp");
      setOtp("");
      setError(null);
      setNotice(null);
      startResendCooldown();
      return true;
    }
    if (res.status === "reauth_required") {
      setTargetPhoneE164(res.phoneE164);
      setStep("reauth");
      setOtp("");
      setError(null);
      setNotice(res.message);
      startResendCooldown();
      return true;
    }
    if (res.status === "new_otp_resent") {
      setTargetPhoneE164(res.phoneE164);
      setStep("otp");
      setOtp("");
      setError(null);
      setNotice(res.message);
      startResendCooldown();
      return true;
    }
    return false;
  };

  const handleSendNewPhone = async (event: React.FormEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (busy) return;
    setError(null);
    setNotice(null);

    const normalized = normalizePhoneChangeE164(phoneInput);
    if (!normalized) {
      setError("Enter a valid 10-digit mobile number.");
      return;
    }
    const currentNormalized = currentPhone ? normalizePhoneChangeE164(currentPhone) : null;
    if (currentNormalized && currentNormalized === normalized) {
      setError("That phone number is already linked to your account.");
      return;
    }

    setBusy(true);
    const res = await activeService.startNewPhoneOtp(normalized);
    if (!mountedRef.current) return;
    setBusy(false);

    if (applyOtpSendOutcome(res)) return;
    if (res.status === "error" && res.code !== "CANCELLED") {
      setError(res.message);
      if (res.stepHint === "phone") setStep("phone");
    }
  };

  const handleVerify = async (event: React.FormEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (busy) return;
    setError(null);

    const isConfirmRetry = step === "confirm_retry";
    const digits = otp.replace(/\D/g, "");
    if (!isConfirmRetry && !/^\d{6}$/.test(digits)) {
      setError("Enter the 6-digit code.");
      return;
    }

    setBusy(true);
    const res = await activeService.verifyOtpAndUpdatePhone(isConfirmRetry ? "" : digits);
    if (!mountedRef.current) return;
    setBusy(false);

    if (res.status === "completed") {
      activeService.cancel();
      onSuccess(res.phoneE164);
      onClose();
      return;
    }
    if (applyOtpSendOutcome(res)) return;
    if (res.status === "error" && res.code !== "CANCELLED") {
      setError(res.message);
      if (res.code === "AUTH_CODE_EXPIRED") {
        setResendIn(0);
        setResendDeadlineMs(0);
      }
      if (res.stepHint) setStep(res.stepHint);
    }
  };

  const handleResend = async () => {
    if (busy || resendIn > 0) return;
    setError(null);
    setNotice(null);
    setBusy(true);
    const res = await activeService.resendNewPhoneOtp();
    if (!mountedRef.current) return;
    setBusy(false);

    if (applyOtpSendOutcome(res)) return;
    if (res.status === "error" && res.code !== "CANCELLED") {
      setError(res.message);
    }
  };

  const handleBackToPhone = () => {
    if (busy) return;
    activeService.cancel();
    setStep("phone");
    setOtp("");
    setError(null);
    setNotice(null);
    setResendIn(0);
    setResendDeadlineMs(0);
  };

  const isPhoneStep = step === "phone";
  const isConfirmRetryStep = step === "confirm_retry";
  const title = isPhoneStep ? "Change mobile number" : "Verify mobile number";
  const description = isPhoneStep
    ? currentPhone
      ? `Current number ${displayPhone(currentPhone)}. Enter your new 10-digit mobile number — we'll send a verification code by SMS.`
      : "Enter your new 10-digit mobile number. We'll send a verification code by SMS."
    : step === "reauth"
      ? `For your security, enter the 6-digit code sent to your current number ${displayPhone(currentPhone) || "on file"}.`
      : isConfirmRetryStep
        ? "Your mobile number was verified. Tap Retry sync to finish updating your profile."
        : `Enter the 6-digit code sent to ${displayPhone(targetPhoneE164)}.`;

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 p-0 backdrop-blur-xs sm:items-center sm:p-4"
      onClick={requestClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={TITLE_ID}
        aria-describedby={DESCRIPTION_ID}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        className="relative flex max-h-[90dvh] w-full max-w-[480px] flex-col overflow-hidden rounded-t-3xl border border-divider bg-surface shadow-2xl outline-none sm:rounded-3xl"
      >
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-divider p-4 sm:p-5">
          <h3 id={TITLE_ID} className="type-headline-medium text-text">
            {title}
          </h3>
          <button
            type="button"
            onClick={requestClose}
            disabled={busy}
            aria-label="Close phone change dialog"
            className="grid h-11 w-11 place-items-center rounded-full bg-bg-secondary text-text-secondary transition-colors hover:text-text disabled:opacity-40"
          >
            <X className="h-5 w-5" aria-hidden />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4 sm:p-6">
          <p id={DESCRIPTION_ID} className="type-body-medium text-text-secondary">
            {description}
          </p>

          {/*
            Dedicated reCAPTCHA host for phone change — never collides with login's
            host and stays mounted across phone/OTP/reauth step switches. React
            never renders children into this node (the SDK owns its children).
          */}
          <div className="flex w-full justify-center" aria-hidden="true">
            <div id={PHONE_CHANGE_RECAPTCHA_CONTAINER_ID} className="h-px w-px" />
          </div>

          {notice && (
            <p
              role="status"
              className="rounded-xl bg-primary/10 px-3 py-2.5 type-body-small text-text-primary"
            >
              {notice}
            </p>
          )}

          {isPhoneStep ? (
            <form onSubmit={handleSendNewPhone} noValidate className="space-y-4">
              <div>
                <label
                  htmlFor="phone-change-new-phone"
                  className="mb-1.5 block type-label-large text-text-secondary"
                >
                  New mobile number
                </label>
                <div className="flex min-h-[56px] items-center rounded-[var(--radius-medium)] border-[1.5px] border-divider bg-surface px-4 focus-within:border-primary">
                  <span className="mr-3 shrink-0 border-r border-divider pr-3 type-body-large font-semibold text-text-primary">
                    +91
                  </span>
                  <input
                    id="phone-change-new-phone"
                    ref={phoneInputRef}
                    type="tel"
                    inputMode="numeric"
                    autoComplete="tel-national"
                    maxLength={10}
                    placeholder="9876543210"
                    disabled={busy}
                    value={phoneInput}
                    onChange={(e) => setPhoneInput(e.target.value.replace(/\D/g, "").slice(0, 10))}
                    aria-invalid={Boolean(error) || undefined}
                    aria-describedby={error ? ERROR_ID : undefined}
                    className="min-h-11 w-full min-w-0 flex-1 bg-transparent type-body-large font-medium text-text-primary outline-none placeholder:text-text-placeholder"
                  />
                </div>
              </div>

              {error && (
                <div id={ERROR_ID} role="alert">
                  <p className="type-body-medium text-error">{error}</p>
                </div>
              )}

              <div className="flex flex-col-reverse gap-2 pt-2 sm:flex-row">
                <AppButton
                  type="button"
                  variant="outlined"
                  fullWidth
                  disabled={busy}
                  onClick={requestClose}
                >
                  Cancel
                </AppButton>
                <AppButton type="submit" fullWidth loading={busy} loadingLabel="Sending OTP…">
                  Send OTP
                </AppButton>
              </div>
            </form>
          ) : (
            <form onSubmit={handleVerify} noValidate className="space-y-4">
              {!isConfirmRetryStep && (
                <div>
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <label
                      htmlFor="phone-change-otp-input"
                      className="type-label-large text-text-secondary"
                    >
                      6-digit OTP
                    </label>
                    <button
                      type="button"
                      onClick={handleBackToPhone}
                      disabled={busy}
                      className="min-h-11 px-2 type-caption font-semibold text-primary-text hover:underline disabled:opacity-40"
                    >
                      {step === "reauth" ? "Back" : "Change number"}
                    </button>
                  </div>
                  <input
                    id="phone-change-otp-input"
                    ref={otpInputRef}
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={6}
                    placeholder="••••••"
                    disabled={busy}
                    value={otp}
                    onChange={(e) => setOtp(e.target.value.replace(/\D/g, "").slice(0, 6))}
                    aria-invalid={Boolean(error) || undefined}
                    aria-describedby={error ? ERROR_ID : undefined}
                    className="min-h-[52px] w-full rounded-[var(--radius-medium)] border border-divider bg-bg-secondary py-3 text-center text-lg font-semibold tracking-[0.4em] text-text-primary outline-none transition-colors focus:border-primary"
                  />
                </div>
              )}

              {error && (
                <div id={ERROR_ID} role="alert">
                  <p className="type-body-medium text-error">{error}</p>
                </div>
              )}

              <AppButton
                type="submit"
                fullWidth
                loading={busy}
                disabled={!isConfirmRetryStep && otp.length !== 6}
                loadingLabel={isConfirmRetryStep ? "Syncing mobile number…" : "Verifying OTP…"}
              >
                {isConfirmRetryStep
                  ? "Retry sync"
                  : step === "reauth"
                    ? "Confirm current number"
                    : "Verify & update"}
              </AppButton>

              {!isConfirmRetryStep && (
                <div className="flex justify-center">
                  <button
                    type="button"
                    disabled={busy || resendIn > 0}
                    onClick={() => void handleResend()}
                    className="min-h-11 cursor-pointer px-3 type-caption font-semibold text-primary-text hover:underline disabled:cursor-default disabled:text-text-secondary disabled:no-underline"
                  >
                    {resendIn > 0 ? `Resend code in ${resendIn}s` : "Resend code"}
                  </button>
                </div>
              )}

              {isConfirmRetryStep && (
                <div className="flex justify-center">
                  <AppButton type="button" variant="ghost" disabled={busy} onClick={requestClose}>
                    Close
                  </AppButton>
                </div>
              )}

              {step === "reauth" && (
                <p className="flex items-center justify-center gap-1.5 text-center type-caption text-text-secondary">
                  <ShieldCheck className="h-4 w-4 shrink-0" aria-hidden />
                  After confirming, we&apos;ll send a new code to your new number.
                </p>
              )}
            </form>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

export default PhoneChangeModal;
