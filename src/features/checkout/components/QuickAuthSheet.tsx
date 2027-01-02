import * as React from "react";
import { createPortal } from "react-dom";
import { X, ShieldCheck, Lock } from "lucide-react";
import { motion, AnimatePresence } from "motion/react";
import { toast } from "sonner";
import { useAuthStore } from "@/features/auth/state/authStore";
import { authService } from "@/features/auth/services/authService";
import { authAttempts } from "@/features/auth/state/authAttempts";
import { RecaptchaHost } from "@/features/auth/components/RecaptchaHost";
import { sanitizePhone, validateOtp, validatePhone } from "@/features/auth/utils/validators";
import { useDialogA11y } from "@/features/menu/utils/dialogA11y";
import { HapticService } from "@/core/services/haptics";
import { toUserMessage } from "@/core/errors/userMessages";

interface QuickAuthSheetProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess: () => void;
}

const TITLE_ID = "checkout-auth-title";
const DESCRIPTION_ID = "checkout-auth-description";

export function QuickAuthSheet({ isOpen, onClose, onSuccess }: QuickAuthSheetProps) {
  const [phone, setPhone] = React.useState("");
  const [otp, setOtp] = React.useState("");
  const [step, setStep] = React.useState<"phone" | "otp">("phone");
  const [busy, setBusy] = React.useState(false);
  const [resendIn, setResendIn] = React.useState(0);

  const requestOtp = useAuthStore((s) => s.requestOtp);
  const verifyOtp = useAuthStore((s) => s.verifyOtp);
  const resendOtp = useAuthStore((s) => s.resendOtp);
  const changePhone = useAuthStore((s) => s.changePhone);
  const challenge = useAuthStore((s) => s.challenge);

  const panelRef = React.useRef<HTMLDivElement>(null);
  const phoneInputRef = React.useRef<HTMLInputElement>(null);
  const activeHandleRef = React.useRef<string | undefined>(undefined);
  const activeEpochRef = React.useRef<number | undefined>(undefined);
  const challengeRef = React.useRef(challenge);
  React.useEffect(() => {
    challengeRef.current = challenge;
  }, [challenge]);

  // The sheet is a real modal: Escape, focus entry, Tab trap, focus restore to
  // the pay button and a scroll lock all come from the shared dialog helper —
  // a portal `aria-modal` with only an Escape listener let Tab walk into the
  // page (and the app-shell pay bar) behind it.
  useDialogA11y({
    open: isOpen,
    onClose,
    containerRef: panelRef,
    initialFocusRef: phoneInputRef,
  });

  // On open, resume an active `checkout` challenge (never another flow's);
  // otherwise reset sheet state so stale OTP/phone never leaks between attempts.
  React.useEffect(() => {
    if (!isOpen) return;
    const resumed = authService.resumeChallenge("checkout");
    const storeChallenge = challengeRef.current;
    const canResume =
      Boolean(resumed) &&
      (!storeChallenge ||
        (storeChallenge.flow === "checkout" &&
          (storeChallenge.handle ?? storeChallenge.otpToken) === resumed?.handle));

    if (resumed && canResume) {
      const digits = resumed.phone.replace(/\D/g, "").slice(-10);
      if (digits.length === 10) setPhone(digits);
      activeHandleRef.current = resumed.handle;
      activeEpochRef.current =
        storeChallenge?.flow === "checkout" && storeChallenge.intentEpoch !== undefined
          ? storeChallenge.intentEpoch
          : authAttempts.getIntentEpoch();
      const remaining =
        storeChallenge?.flow === "checkout"
          ? Math.max(
              0,
              Math.ceil(
                (storeChallenge.requestedAt + storeChallenge.resendAfterSec * 1000 - Date.now()) /
                  1000,
              ),
            )
          : 0;
      setStep("otp");
      setOtp("");
      setBusy(false);
      setResendIn(remaining);
      return;
    }

    activeHandleRef.current = undefined;
    activeEpochRef.current = undefined;
    setStep("phone");
    setOtp("");
    setBusy(false);
    setResendIn(0);
  }, [isOpen]);

  // Keep the visible countdown aligned with the store-enforced cooldown for the
  // active checkout challenge (60s from authService; mocks without a challenge
  // record keep the local 30s countdown).
  React.useEffect(() => {
    if (!isOpen || step !== "otp" || challenge?.flow !== "checkout") return;
    const remaining = Math.max(
      0,
      Math.ceil((challenge.requestedAt + challenge.resendAfterSec * 1000 - Date.now()) / 1000),
    );
    setResendIn(remaining);
  }, [isOpen, step, challenge?.flow, challenge?.requestedAt, challenge?.resendAfterSec]);

  // Resend is a real countdown, not a disabled-after-one-tap dead end: a code
  // that never arrives is the most common OTP failure at the till.
  React.useEffect(() => {
    if (resendIn <= 0) return undefined;
    const timer = window.setTimeout(() => setResendIn((value) => value - 1), 1000);
    return () => window.clearTimeout(timer);
  }, [resendIn]);

  // Returning from the OTP step ("Change Number") unmounts the focused button,
  // which would drop focus on <body> while the dialog is still open.
  React.useEffect(() => {
    if (isOpen && step === "phone") phoneInputRef.current?.focus({ preventScroll: true });
  }, [isOpen, step]);

  const handleSendOtp = async (e?: React.FormEvent) => {
    e?.preventDefault();
    // Canonical validators (same as the login screen): rejects overlong
    // input and non-[6-9]-series numbers instead of silently re-targeting
    // with slice(-10) — which burned real SMS on invalid numbers.
    const validation = validatePhone(phone);
    if (!validation.valid) {
      toast.error(validation.error ?? "Please enter a valid 10-digit mobile number");
      return;
    }

    setBusy(true);
    void HapticService.impact("medium");

    // Firebase sends the code by SMS. The service echoes the channel back, so
    // asking for WhatsApp here only relabelled an SMS — say SMS and mean it.
    const res = await requestOtp(`+91${sanitizePhone(phone)}`, "sms", undefined, "checkout");
    setBusy(false);

    if (res.ok) {
      const resumed = authService.resumeChallenge("checkout");
      const storeChallenge = challengeRef.current;
      activeHandleRef.current =
        resumed?.handle ??
        (storeChallenge?.flow === "checkout"
          ? (storeChallenge.handle ?? storeChallenge.otpToken)
          : undefined);
      activeEpochRef.current = authAttempts.getIntentEpoch();
      setStep("otp");
      setResendIn(30);
      toast.success("Verification code sent by SMS");
    } else {
      // P1-13: the store hands back the raw Firebase message — never toast it.
      console.error("[auth] checkout OTP request failed");
      toast.error(toUserMessage(res));
    }
  };

  const handleResendOtp = async () => {
    setBusy(true);
    void HapticService.impact("medium");

    const res = resendOtp
      ? await resendOtp("checkout")
      : await requestOtp(`+91${sanitizePhone(phone)}`, "sms", undefined, "checkout");
    setBusy(false);

    if (res.ok) {
      const resumed = authService.resumeChallenge("checkout");
      const storeChallenge = challengeRef.current;
      activeHandleRef.current =
        resumed?.handle ??
        (storeChallenge?.flow === "checkout"
          ? (storeChallenge.handle ?? storeChallenge.otpToken)
          : activeHandleRef.current);
      activeEpochRef.current = authAttempts.getIntentEpoch();
      setOtp("");
      setResendIn(30);
      toast.success("Verification code sent by SMS");
    } else {
      console.error("[auth] checkout OTP resend failed");
      toast.error(toUserMessage(res));
    }
  };

  const handleVerifyOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    const otpCheck = validateOtp(otp);
    if (!otpCheck.valid) {
      toast.error(otpCheck.error ?? "Please enter the complete verification code");
      return;
    }

    const resumed = authService.resumeChallenge("checkout");
    const storeChallenge = challengeRef.current;
    const handle =
      (storeChallenge?.flow === "checkout"
        ? (storeChallenge.handle ?? storeChallenge.otpToken)
        : undefined) ??
      resumed?.handle ??
      activeHandleRef.current;
    if (!handle) {
      toast.error("No active verification session found. Please request a new code.");
      setStep("phone");
      setOtp("");
      return;
    }

    const intentEpoch =
      (storeChallenge?.flow === "checkout" ? storeChallenge.intentEpoch : undefined) ??
      activeEpochRef.current ??
      authAttempts.getIntentEpoch();
    if (!authAttempts.isIntentEpochCurrent(intentEpoch)) {
      activeHandleRef.current = undefined;
      activeEpochRef.current = undefined;
      toast.error("This sign-in attempt was cancelled. Please request a new code.");
      setStep("phone");
      setOtp("");
      return;
    }

    setBusy(true);
    void HapticService.impact("medium");

    const res = await verifyOtp("checkout", handle, otp);
    setBusy(false);

    if (res.ok) {
      // A newer request, phone change, or logout while confirming must never
      // complete checkout against a stale intent epoch.
      if (!authAttempts.isIntentEpochCurrent(intentEpoch)) {
        activeHandleRef.current = undefined;
        activeEpochRef.current = undefined;
        setOtp("");
        return;
      }
      activeHandleRef.current = undefined;
      activeEpochRef.current = undefined;
      // Loyalty is retired (owner decision 2026-11-20: "Loyalty no: hide coins,
      // tiers and points everywhere"). This path used to pull a coin balance
      // from the server after verification; nothing renders or spends it any
      // more, so there is no balance to refresh. Sign-in itself is unaffected.
      toast.success("Verified successfully!");
      onSuccess();
      onClose();
    } else {
      // P1-13: raw `Firebase: Error (auth/invalid-verification-code).` etc.
      console.error("[auth] checkout OTP verify failed");
      toast.error(toUserMessage(res));
    }
  };

  const sheet = (
    <AnimatePresence>
      {isOpen && (
        <div
          className="fixed inset-0 z-[70] flex items-end justify-center bg-text-primary/40 p-0 backdrop-blur-sm sm:items-center sm:p-4 dark:bg-background/70"
          onClick={onClose}
        >
          <motion.div
            ref={panelRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby={TITLE_ID}
            aria-describedby={DESCRIPTION_ID}
            tabIndex={-1}
            initial={{ opacity: 0, y: 64 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 64 }}
            transition={{ type: "spring", damping: 30, stiffness: 380 }}
            onClick={(e) => e.stopPropagation()}
            className="max-h-[92dvh] w-full max-w-[520px] overflow-y-auto overscroll-contain rounded-t-[var(--radius-xlarge)] border border-border border-b-0 bg-surface px-5 pb-[max(1.25rem,env(safe-area-inset-bottom,0px))] pt-3 shadow-2xl sm:rounded-[var(--radius-xlarge)] sm:border-b"
          >
            {/* Drag handle — fixed shape, never compressed */}
            <div className="mx-auto mb-3 h-1.5 w-10 shrink-0 rounded-full bg-divider" aria-hidden />
            {/* Header */}
            <div className="flex items-center justify-between gap-3 border-b border-border pb-3">
              <div className="flex min-w-0 items-center gap-2">
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
                  <Lock className="h-4 w-4" aria-hidden />
                </div>
                <div className="min-w-0">
                  <h3 id={TITLE_ID} className="type-title-large text-text-primary">
                    Quick sign-in
                  </h3>
                  <p id={DESCRIPTION_ID} className="type-caption text-text-secondary">
                    We&apos;ll text you a 6-digit code
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={onClose}
                aria-label="Close login dialog"
                className="flex h-11 w-11 min-h-11 min-w-11 shrink-0 items-center justify-center rounded-full bg-bg-secondary text-text-secondary transition-colors hover:text-text-primary"
              >
                <X className="h-4 w-4" aria-hidden />
              </button>
            </div>

            {/* One invisible reCAPTCHA host for the whole sheet lifetime. It
                must NOT live inside the phone form: switching to the OTP step
                unmounted it, so "Resend code" ran with no bound verifier and
                failed with RECAPTCHA_UNAVAILABLE. Kept here, both the first
                send and the resend acquire the same verifier. */}
            <RecaptchaHost flow="checkout" />

            {step === "phone" ? (
              <form onSubmit={handleSendOtp} className="mt-4 space-y-4">
                <div>
                  <label
                    htmlFor="checkout-phone"
                    className="mb-1.5 block type-caption font-medium text-text-primary"
                  >
                    Mobile Number
                  </label>
                  <div className="text-field flex min-h-12 items-center rounded-[var(--radius-medium)] border border-border bg-bg-secondary px-3 transition-colors focus-within:border-primary">
                    <span className="mr-2 shrink-0 border-r border-border pr-2 type-caption font-semibold text-text-primary">
                      +91
                    </span>
                    <input
                      id="checkout-phone"
                      ref={phoneInputRef}
                      type="tel"
                      required
                      maxLength={10}
                      inputMode="numeric"
                      placeholder="98765 43210"
                      value={phone}
                      onChange={(e) => setPhone(e.target.value.replace(/\D/g, ""))}
                      className="min-h-11 w-full bg-transparent text-base font-semibold text-text-primary outline-none focus:outline-none focus-visible:outline-none"
                    />
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={busy || phone.length < 10}
                  className="flex min-h-12 w-full cursor-pointer items-center justify-center gap-2 rounded-full bg-primary py-3 type-button text-primary-foreground shadow-md transition-colors hover:bg-primary-hover active:scale-[0.98] disabled:opacity-50"
                >
                  <span>{busy ? "Sending OTP..." : "Get Verification Code"}</span>
                </button>
              </form>
            ) : (
              <form onSubmit={handleVerifyOtp} className="mt-4 space-y-4">
                <div>
                  <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
                    <label
                      htmlFor="checkout-otp"
                      className="type-caption font-medium text-text-primary"
                    >
                      Enter 6-Digit OTP Code
                    </label>
                    <button
                      type="button"
                      onClick={() => {
                        activeHandleRef.current = undefined;
                        activeEpochRef.current = undefined;
                        changePhone?.();
                        setOtp("");
                        setResendIn(0);
                        setStep("phone");
                      }}
                      className="-mr-2 inline-flex min-h-11 cursor-pointer items-center px-2 type-caption font-semibold text-primary-text hover:underline"
                    >
                      Change Number
                    </button>
                  </div>
                  <div className="text-field rounded-[var(--radius-medium)] border border-border bg-bg-secondary transition-colors focus-within:border-primary">
                    <input
                      id="checkout-otp"
                      type="text"
                      required
                      maxLength={6}
                      inputMode="numeric"
                      placeholder="••••••"
                      value={otp}
                      onChange={(e) => setOtp(e.target.value.replace(/\D/g, ""))}
                      className="min-h-[52px] w-full bg-transparent py-3 text-center text-lg font-semibold tracking-[0.4em] text-text-primary outline-none focus:outline-none focus-visible:outline-none"
                      autoFocus
                    />
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={busy || otp.replace(/\D/g, "").length !== 6}
                  className="flex min-h-12 w-full cursor-pointer items-center justify-center gap-2 rounded-full bg-primary py-3 type-button text-primary-foreground shadow-md transition-colors hover:bg-primary-hover active:scale-[0.98] disabled:opacity-50"
                >
                  <ShieldCheck className="h-4 w-4" aria-hidden />
                  <span>{busy ? "Verifying..." : "Verify & Place Order"}</span>
                </button>

                <div className="text-center">
                  <button
                    type="button"
                    disabled={busy || resendIn > 0}
                    onClick={() => void handleResendOtp()}
                    className="inline-flex min-h-11 cursor-pointer items-center px-3 type-caption font-semibold text-primary-text hover:underline disabled:cursor-default disabled:text-text-secondary disabled:no-underline"
                  >
                    {resendIn > 0 ? `Resend code in ${resendIn}s` : "Resend code"}
                  </button>
                </div>
              </form>
            )}
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );

  if (typeof document === "undefined") return sheet;
  return createPortal(sheet, document.body);
}
