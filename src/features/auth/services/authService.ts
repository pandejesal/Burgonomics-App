import { fail, ok, type ApiResult } from "@/core/network/http";
import { DEFAULT_DELIVERY_METHOD } from "@/features/auth/utils/validators";
import { isSyntheticEmail } from "@/features/profile/state/profileStore";
import { auth } from "@/core/config/firebase";
import { logger } from "@/core/logging/logger";
import { RecaptchaVerifier, signInWithPhoneNumber, type ConfirmationResult } from "firebase/auth";
import {
  acquireForFlow,
  dirtyFlow,
  isFlowMounted,
  isFlowSolved,
} from "@/features/auth/state/authBinding";
import {
  firebaseAuthCode,
  mapFirebaseAuthCode,
  authCopy,
  type AuthFlowId,
} from "@/features/auth/utils/authErrors";
import { authAttempts } from "@/features/auth/state/authAttempts";

export interface RequestOtpResponse {
  otpToken: string;
  expiresInSec: number;
  resendAfterSec: number;
  code?: string;
  deliveryMethod?: "whatsapp" | "sms";
  /** Opaque ChallengeHandle for this attempt (P-54); verify resolves it, not a global. */
  handle?: string;
  /** Flow that owned the attempt when the SMS was issued. */
  flow?: AuthFlowId;
  /** Bound host element id recorded for ownership diagnostics (verifier still by flow). */
  hostId?: string;
}

export interface VerifyOtpResponse {
  accessToken: string;
  refreshToken: string;
  user: { id: string; phone: string; name?: string; email?: string };
  /** Exact session this operation created; used to discard only it. */
  sessionRef?: { uid: string; refreshToken: string };
  payload?: any;
}

let recaptchaVerifier: RecaptchaVerifier | null = null;

/**
 * P-54: attempt-scoped challenges keyed by an opaque ChallengeHandle instead of
 * one module-global `confirmationResult`. Each issued attempt keeps its own
 * ConfirmationResult, FlowId, HostId and `intentEpoch`, so another phone-number
 * request can never swap which confirmation a handle points to.
 */
interface OwnedChallenge {
  handle: string;
  flow: AuthFlowId;
  hostId?: string;
  phone: string;
  confirmation: ConfirmationResult;
  intentEpoch: number;
}

const challengesByHandle = new Map<string, OwnedChallenge>();
/** Compatibility index for legacy direct service callers passing phone E164. */
const handleByPhone = new Map<string, string>();

/**
 * Hard deadline for the `signInWithPhoneNumber` round-trip. The reCAPTCHA
 * widget can silently block (off-screen / behind keyboard / challenge unsolved),
 * in which case the SDK promise never settles and the UI shows a spinner
 * forever. Racing against this deadline ensures the customer always gets
 * feedback.
 */
export const AUTH_REQUEST_DEADLINE_MS = 60_000;

/**
 * Bounds `verifier.render()`. A blocked reCAPTCHA script (WebView, offline,
 * proxy) can leave render pending forever, which would hang the request before
 * the SMS deadline is even armed.
 */
export const RECAPTCHA_RENDER_DEADLINE_MS = 20_000;

/** Internal sentinels; never shown to a customer. */
const DEADLINE_SENTINEL = "AUTH_REQUEST_DEADLINE";
const RENDER_SENTINEL = "AUTH_RECAPTCHA_RENDER_DEADLINE";

/**
 * Bumped on every cancel / new request. A Firebase callback that resolves
 * after the user moved on must not install itself as the current challenge,
 * and a confirm that lands late must not leave its session behind.
 */
let challengeGeneration = 0;

/** One confirm per service instance: prevents two owned verifies for one uid. */
let verifyInFlight = false;

export interface AuthSessionRef {
  uid: string;
  refreshToken: string;
}

const normalizePhoneE164 = (phone: string): string => {
  const cleaned = phone.replace(/[^\d+]/g, "");
  if (cleaned.startsWith("+")) return cleaned;
  if (cleaned.startsWith("91") && cleaned.length === 12) return `+${cleaned}`;
  return `+91${cleaned.replace(/^0+/, "")}`;
};

/** Same handle minting rule as authAttempts: cryptographic UUID, never a phone. */
function createChallengeHandle(): string {
  const cryptoApi = globalThis.crypto;
  if (typeof cryptoApi?.randomUUID === "function") return cryptoApi.randomUUID();
  if (typeof cryptoApi?.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    cryptoApi.getRandomValues(bytes);
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  }
  throw new Error("AUTH_RANDOM_UNAVAILABLE");
}

function clearIssuedChallenges(): void {
  challengesByHandle.clear();
  handleByPhone.clear();
}

function isIntentEpochCurrent(epoch: number): boolean {
  return authAttempts.isIntentEpochCurrent(epoch);
}

function resetLegacyVerifier(verifier: RecaptchaVerifier): void {
  if (recaptchaVerifier !== verifier) return;
  try {
    verifier.clear();
  } catch {
    // The next request constructs a fresh verifier.
  }
  recaptchaVerifier = null;
}

export const authService = {
  /**
   * Initializes real RecaptchaVerifier bound to the specified container.
   * Uses explicit render for reliable operation inside Capacitor WebViews.
   */
  initRecaptcha(containerId: string = "recaptcha-container") {
    if (typeof window === "undefined") return;
    const element = document.getElementById(containerId);
    if (!element) {
      console.warn(`[Auth] Recaptcha container #${containerId} not found in DOM`);
      return;
    }
    try {
      if (recaptchaVerifier) {
        try {
          recaptchaVerifier.clear();
        } catch {
          // ignore
        }
        recaptchaVerifier = null;
      }
      while (element.firstChild) element.removeChild(element.firstChild);
      const verifier = new RecaptchaVerifier(auth, containerId, {
        size: "invisible",
        callback: () => {
          // Firebase resolved the invisible verification token.
        },
        "expired-callback": () => {
          console.warn("[Auth] reCAPTCHA expired, will re-render on next request.");
          resetLegacyVerifier(verifier);
        },
        "error-callback": () => {
          console.warn("[Auth] reCAPTCHA failed, will re-render on next request.");
          resetLegacyVerifier(verifier);
        },
      });
      recaptchaVerifier = verifier;
      window.recaptchaVerifier = verifier;
    } catch (err) {
      logger.warn("auth.recaptcha_render_failed", { code: firebaseAuthCode(err) ?? "unknown" });
    }
  },

  /**
   * Drops the issued Firebase phone challenges and bumps the shared intent
   * epoch. An in-flight confirm that resolves afterwards sees the epoch
   * mismatch and discards only the session it minted.
   */
  cancelChallenge() {
    clearIssuedChallenges();
    challengeGeneration += 1;
    authAttempts.invalidateAuthAttempts("userReset");
  },

  /**
   * Route transfer (P-54): `/auth/otp` adopts a handle issued on `login` (or
   * another flow) so the attempt's flow ownership follows the mounted screen,
   * matching `authAttempts.adoptChallenge` semantics. Never mints a new SMS.
   */
  adoptChallenge(
    toFlow: AuthFlowId,
    handle: string,
  ): { ok: true } | { ok: false; code: "CHALLENGE_MISMATCH" | "STALE_EPOCH" } {
    const record = challengesByHandle.get(handle);
    if (!record || verifyInFlight) return { ok: false, code: "CHALLENGE_MISMATCH" };
    if (!isIntentEpochCurrent(record.intentEpoch)) return { ok: false, code: "STALE_EPOCH" };
    if (!isFlowMounted(toFlow)) return { ok: false, code: "CHALLENGE_MISMATCH" };
    if (record.flow !== toFlow) record.flow = toFlow;
    return { ok: true };
  },

  /** Read-only resume of an issued handle already owned by `flow` (no network). */
  resumeChallenge(flow: AuthFlowId): {
    handle: string;
    flow: AuthFlowId;
    phone: string;
    hostId?: string;
  } | null {
    for (const record of challengesByHandle.values()) {
      if (record.flow === flow && isIntentEpochCurrent(record.intentEpoch)) {
        return {
          handle: record.handle,
          flow: record.flow,
          phone: record.phone,
          ...(record.hostId ? { hostId: record.hostId } : {}),
        };
      }
    }
    return null;
  },

  clearRecaptcha() {
    if (recaptchaVerifier) {
      try {
        recaptchaVerifier.clear();
      } catch {
        // ignore
      }
      recaptchaVerifier = null;
    }
  },

  /**
   * The verifier for a screen, from the surface that actually rendered one.
   *
   * The launch login form mounts `<RecaptchaHost flow="login" />`, which owns a
   * per-mount element id — not the legacy `#recaptcha-container`. Looking up
   * only the legacy id made every web sign-in fail with
   * "Verification check failed to load" while the host was on screen. Prefer
   * the bound host; fall back to the legacy container that the OTP screen (and
   * native WebViews) still render.
   */
  verifierForFlow(flow: AuthFlowId): RecaptchaVerifier | null {
    const acquired = acquireForFlow(flow);
    if (acquired.ok) {
      recaptchaVerifier = acquired.verifier;
      return acquired.verifier;
    }
    if (isFlowMounted(flow)) {
      // The host exists but is mid-render (or failed). Never construct a second
      // verifier against a container this flow does not own.
      return null;
    }
    if (!recaptchaVerifier) authService.initRecaptcha("recaptcha-container");
    return recaptchaVerifier;
  },

  async requestOtp(
    phone: string,
    deliveryMethod: "whatsapp" | "sms" = DEFAULT_DELIVERY_METHOD,
    _otpToken?: string,
    flow: AuthFlowId = "login",
  ): Promise<ApiResult<RequestOtpResponse>> {
    // Drop the previous challenge handles before the first await: a request
    // that is superseded mid-flight must not leave an older code confirmable,
    // and `intentEpoch` fences a cancel that landed during render/SMS.
    challengeGeneration += 1;
    const generation = challengeGeneration;
    const intentEpoch = authAttempts.getIntentEpoch();
    clearIssuedChallenges();
    try {
      const formattedPhone = normalizePhoneE164(phone);

      const verifier = authService.verifierForFlow(flow);
      if (!verifier) {
        return fail(
          "RECAPTCHA_UNAVAILABLE",
          "Verification check failed to load. Please refresh the page and try again.",
        );
      }

      // Explicitly trigger render if not yet rendered — bounded, because a
      // blocked reCAPTCHA script must not hang the flow before the SMS deadline
      // is even armed (this is the WebView/offline case).
      let renderTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          verifier.render(),
          new Promise<never>((_resolve, reject) => {
            renderTimer = setTimeout(
              () => reject(new Error(RENDER_SENTINEL)),
              RECAPTCHA_RENDER_DEADLINE_MS,
            );
          }),
        ]);
      } catch (renderError: any) {
        if (isFlowMounted(flow)) dirtyFlow(flow);
        else resetLegacyVerifier(verifier);
        if (renderError?.message === RENDER_SENTINEL) {
          authService.cancelChallenge();
        }
        return fail("RECAPTCHA_RENDER_FAILED", authCopy("RECAPTCHA_RENDER_FAILED"));
      } finally {
        if (renderTimer) clearTimeout(renderTimer);
      }

      if (!isIntentEpochCurrent(intentEpoch)) {
        if (isFlowMounted(flow)) dirtyFlow(flow);
        return fail("STALE_EPOCH", authCopy("STALE_EPOCH"));
      }

      // Firebase executes the invisible verifier.verify() challenge inside
      // signInWithPhoneNumber, so it starts only after Continue. No visible
      // checkbox, test number or App Check bypass is involved. Race the whole
      // SDK call against the existing deadline so a blocked WebView cannot spin
      // forever; the timer is cleared on every outcome.
      const sdkPromise = signInWithPhoneNumber(auth, formattedPhone, verifier);
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<never>((_resolve, reject) => {
        deadlineTimer = setTimeout(
          () => reject(new Error(DEADLINE_SENTINEL)),
          AUTH_REQUEST_DEADLINE_MS,
        );
      });

      let result: Awaited<typeof sdkPromise>;
      try {
        result = await Promise.race([sdkPromise, deadline]);
      } catch (raceError: any) {
        if (raceError?.message === DEADLINE_SENTINEL) {
          // Capture before dirtying: dirtyFlow() resets the solved flag.
          const wasSolved = isFlowSolved(flow);
          // The SDK promise is still pending — attach a no-op catch so its
          // eventual rejection cannot surface as unhandled, then clean up the
          // reCAPTCHA state so the customer can retry.
          sdkPromise.catch(() => {});
          challengeGeneration += 1;
          clearIssuedChallenges();
          if (isFlowMounted(flow)) {
            dirtyFlow(flow);
            recaptchaVerifier = null;
          } else if (recaptchaVerifier) {
            try {
              recaptchaVerifier.clear();
            } catch {
              // ignore
            }
            recaptchaVerifier = null;
            authService.initRecaptcha("recaptcha-container");
          }
          // An unsolved invisible check means no code was dispatched. A solved
          // check whose provider request hangs has a genuinely unknown outcome.
          const deadlineCode = wasSolved ? "AUTH_LAST_ATTEMPT_UNKNOWN" : "AUTH_CAPTCHA_TIMEOUT";
          return fail(deadlineCode, authCopy(deadlineCode));
        }
        // Not a deadline — re-throw so the outer catch handles it.
        throw raceError;
      } finally {
        if (deadlineTimer) clearTimeout(deadlineTimer);
      }

      if (generation !== challengeGeneration || !isIntentEpochCurrent(intentEpoch)) {
        // Cancelled / superseded while the SMS was being dispatched.
        return fail("AUTH_OTP_SUPERSEDED", "This code request was cancelled. Please try again.");
      }
      const handle = createChallengeHandle();
      // Metadata only: the verifier itself is still acquired per-flow above.
      const hostId =
        typeof document !== "undefined"
          ? document.querySelector<HTMLElement>(`[data-recaptcha-flow="${flow}"]`)?.id || undefined
          : undefined;
      const owned: OwnedChallenge = {
        handle,
        flow,
        ...(hostId ? { hostId } : {}),
        phone: formattedPhone,
        confirmation: result,
        intentEpoch,
      };
      challengesByHandle.set(handle, owned);
      handleByPhone.set(formattedPhone, handle);

      return ok({
        otpToken: formattedPhone,
        handle,
        flow,
        ...(hostId ? { hostId } : {}),
        expiresInSec: 300,
        resendAfterSec: 60,
        deliveryMethod,
      });
    } catch (error: any) {
      // Code only: the raw Firebase error embeds the phone in message/customData.
      const code = error?.code;
      logger.error("auth.otp_request_failed", error, { code });
      // Reset the widget on error so the customer can retry cleanly. A bound
      // host is marked dirty and re-armed on the SAME element by the next
      // attempt; a legacy container is rebuilt in place.
      if (isFlowMounted(flow)) {
        dirtyFlow(flow);
        recaptchaVerifier = null;
      } else if (recaptchaVerifier) {
        try {
          recaptchaVerifier.clear();
        } catch {
          // ignore
        }
        recaptchaVerifier = null;
        authService.initRecaptcha("recaptcha-container");
      }
      // A failed request must not leave the previous challenge confirmable.
      authService.cancelChallenge();
      const mappedCode = mapFirebaseAuthCode(error, "AUTH_OTP_REQUEST_FAILED");
      return fail(mappedCode, authCopy(mappedCode));
    }
  },

  async verifyOtp(
    otpToken: string,
    code: string,
    flow?: AuthFlowId,
  ): Promise<ApiResult<VerifyOtpResponse>> {
    // One confirm per service instance: two owned verifies for the same uid
    // would race each other and make "which session is mine" ambiguous.
    if (verifyInFlight) {
      return fail("VERIFY_IN_PROGRESS", "A verification is already in progress.");
    }
    // Resolve by opaque ChallengeHandle first. Legacy direct service callers
    // may pass phone E164, which is looked up through the current handle index
    // (never an unscoped module-global ConfirmationResult).
    const handle = challengesByHandle.has(otpToken)
      ? otpToken
      : handleByPhone.get(normalizePhoneE164(otpToken));
    const record = handle ? challengesByHandle.get(handle) : undefined;
    if (!record) {
      return fail(
        "NO_CHALLENGE",
        "No active verification session found. Please request a new code.",
      );
    }
    if (!isIntentEpochCurrent(record.intentEpoch)) {
      return fail("STALE_EPOCH", authCopy("STALE_EPOCH"));
    }
    if (flow && record.flow !== flow) {
      return fail("CHALLENGE_MISMATCH", authCopy("CHALLENGE_MISMATCH"));
    }

    const generation = challengeGeneration;
    const intentEpoch = record.intentEpoch;
    const challenge = record.confirmation;
    verifyInFlight = true;

    try {
      const userCredential = await challenge.confirm(code.trim());
      const user = userCredential.user;

      const accessToken = await user.getIdToken();
      const refreshToken = user.refreshToken;
      const uid = user.uid;
      const sessionRef: AuthSessionRef = { uid, refreshToken };

      // Cancelled while the code was confirming. Firebase has already minted a
      // session, so discard exactly this one — never another identity.
      if (generation !== challengeGeneration || !isIntentEpochCurrent(intentEpoch)) {
        await authService.discardConfirmedSession(sessionRef);
        return fail(
          "AUTH_VERIFY_CANCELLED",
          "Verification was cancelled. Please request a new code.",
        );
      }

      // Firestore user profile sync
      const returnedUser: { id: string; phone: string; name?: string; email?: string } = {
        id: uid,
        phone: user.phoneNumber || record.phone,
      };

      try {
        const { db } = await import("@/core/config/firebase");
        const { doc, getDoc, setDoc } = await import("firebase/firestore");
        const userRef = doc(db, "users", uid);
        const userSnap = await getDoc(userRef);

        if (!userSnap.exists()) {
          await setDoc(userRef, {
            id: uid,
            phone: returnedUser.phone,
            createdAt: new Date().toISOString(),
          });
        } else {
          const profile = userSnap.data();
          returnedUser.name = profile?.fullName || profile?.name;
          // P1-4: legacy docs may carry the fabricated `<phone>@burgonomics.in`
          // address — never let it into the persisted auth user (it feeds the
          // Razorpay prefill + secureStorage cache).
          if (!isSyntheticEmail(profile?.email)) {
            returnedUser.email = profile?.email;
          }
        }
      } catch (dbError) {
        logger.warn("auth.profile_refresh_failed", {
          code: firebaseAuthCode(dbError) ?? "unknown",
        });
      }

      // Re-check the intent epoch after the Firestore await as well: a logout or
      // a newer phone request may have invalidated this attempt meanwhile.
      if (!isIntentEpochCurrent(intentEpoch)) {
        await authService.discardConfirmedSession(sessionRef);
        return fail(
          "AUTH_VERIFY_CANCELLED",
          "Verification was cancelled. Please request a new code.",
        );
      }

      // Consume the challenge handle on success: a used ConfirmationResult must
      // never be confirm()-able again via resume/adopt or a replayed handle.
      challengesByHandle.delete(record.handle);
      if (handleByPhone.get(record.phone) === record.handle) handleByPhone.delete(record.phone);

      return ok({
        accessToken,
        refreshToken,
        user: returnedUser,
        sessionRef,
      });
    } catch (error: any) {
      logger.error("auth.otp_verify_failed", error, { code: error?.code });
      // Authored copy only: provider text can embed the phone number and is
      // never customer-readable.
      const mappedCode = mapFirebaseAuthCode(error, "AUTH_OTP_VERIFY_FAILED");
      return fail(mappedCode, authCopy(mappedCode));
    } finally {
      verifyInFlight = false;
    }
  },

  /**
   * Signs out ONLY the session that a specific verify operation created.
   *
   * `confirm()` mutates Firebase auth state before it returns, so cancelling
   * after that point leaves a live session with no owner. This compares the
   * exact uid AND refresh token captured from that operation, so a different
   * user, or a re-login that produced a new refresh token, is never touched.
   */
  async discardConfirmedSession(ref: AuthSessionRef): Promise<void> {
    try {
      const current = auth.currentUser;
      if (!current) return;
      // Without a captured refresh token there is nothing to compare against,
      // so we cannot prove this session is ours. Refuse rather than guess:
      // a uid-only match would sign out a NEWER session for the same user.
      if (!ref.refreshToken) return;
      if (current.uid !== ref.uid) return;
      if (current.refreshToken !== ref.refreshToken) return;
      await auth.signOut();
    } catch {
      // Cleanup is best effort and must never throw into the auth flow.
    }
  },

  async refresh(
    _refreshToken: string,
  ): Promise<ApiResult<{ accessToken: string; refreshToken: string }>> {
    try {
      await auth.authStateReady();
      const user = auth.currentUser;
      // Lazy-load error copy table so userMessages.ts stays out of authStore chunk.
      const { toUserMessage } = await import("@/core/errors/userMessages");
      if (!user) {
        return fail("AUTH_REFRESH_FAILED", toUserMessage({ code: "AUTH_REFRESH_FAILED" }));
      }
      const accessToken = await user.getIdToken(true);
      return ok({
        accessToken,
        refreshToken: user.refreshToken,
      });
    } catch (error: unknown) {
      logger.warn("auth.token_read_failed", { code: firebaseAuthCode(error) ?? "unknown" });
      const { toUserMessage } = await import("@/core/errors/userMessages");
      return fail("AUTH_REFRESH_FAILED", toUserMessage({ code: "AUTH_REFRESH_FAILED" }));
    }
  },

  async logout(_refreshToken: string | null): Promise<ApiResult<null>> {
    try {
      authService.cancelChallenge();
      await auth.signOut();
      return ok(null);
    } catch (_error) {
      return ok(null);
    }
  },
};

export type AuthService = typeof authService;

declare global {
  interface Window {
    recaptchaVerifier?: any;
    grecaptcha?: any;
  }
}
