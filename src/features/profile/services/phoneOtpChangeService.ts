/**
 * Customer phone-change state machine using Firebase Phone OTP (no SMS vendor).
 *
 * Lifecycle guarantees:
 * - Never signs in or switches accounts: new numbers are verified with
 *   `PhoneAuthProvider.verifyPhoneNumber` and applied with `updatePhoneNumber`
 *   on the ALREADY signed-in `auth.currentUser`.
 * - Single-use OTP material: every verification attempt builds a NEW
 *   `PhoneAuthProvider.credential` object. A credential (and the new-number
 *   `verificationId` that produced it) is NEVER reused after `updatePhoneNumber`
 *   throws `auth/requires-recent-login` or after `reauthenticateWithCredential`
 *   succeeds. Instead the flow proves possession of the CURRENT phone with its
 *   own OTP, then requests a fresh OTP for the new number.
 * - reCAPTCHA verifier lifecycle: one fresh invisible `RecaptchaVerifier` per
 *   OTP send (including Resend and reauth). Old verifiers are `.clear()`ed before
 *   replacement and on complete / cancel / superseded async resolution.
 * - Firestore `users/{uid}.phone` is NEVER written by the client. After Auth
 *   succeeds we force-refresh the ID token and call the audited, idempotent
 *   `POST /auth/phoneChange/confirm` route with `{ newPhone, idempotencyKey }`.
 */
import {
  PhoneAuthProvider,
  RecaptchaVerifier,
  reauthenticateWithCredential as sdkReauthenticateWithCredential,
  updatePhoneNumber as sdkUpdatePhoneNumber,
  type ApplicationVerifier,
  type PhoneAuthCredential,
  type User,
} from "firebase/auth";
import type { ApiResult } from "@/core/network/http";
import { firebaseAuthCode } from "@/features/auth/utils/authErrors";
import type { PhoneChangeConfirmResult } from "./profileService";

export const PHONE_CHANGE_RECAPTCHA_CONTAINER_ID = "phone-change-recaptcha-container";
export const PHONE_OTP_RESEND_COOLDOWN_SEC = 30;
export const PHONE_OTP_RESEND_COOLDOWN_MS = PHONE_OTP_RESEND_COOLDOWN_SEC * 1000;
/** Buffer under the server's 5-minute `auth_time` window to absorb clock skew. */
const RECENT_AUTH_MAX_AGE_MS = 4.5 * 60 * 1000;

export const PHONE_IN_USE_MESSAGE =
  "This number is already linked to another account. Please use a different number or sign in to that account.";

const ALLOWED_PHONE_CHARS_RE = /^[\d+\s()-]+$/;

/** Normalizes an Indian mobile input to E.164 (`+91XXXXXXXXXX`), or null. */
export function normalizePhoneChangeE164(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || !ALLOWED_PHONE_CHARS_RE.test(trimmed)) return null;
  const compact = trimmed.replace(/[\s()-]/g, "");
  if (compact.includes("+")) {
    if (!compact.startsWith("+91") || compact.lastIndexOf("+") !== 0) return null;
  }
  let digits = compact.replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  return digits.length === 10 ? `+91${digits}` : null;
}

export function createPhoneOtpIdempotencyKey(): string {
  const cryptoApi = globalThis.crypto;
  if (typeof cryptoApi?.randomUUID === "function") {
    return `pc_${cryptoApi.randomUUID()}`;
  }
  if (typeof cryptoApi?.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    cryptoApi.getRandomValues(bytes);
    return `pc_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
  }
  return `pc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 14)}`;
}

export interface PhoneChangeFirebaseUser {
  uid: string;
  phoneNumber: string | null;
  getIdToken(forceRefresh?: boolean): Promise<string>;
  getIdTokenResult?(forceRefresh?: boolean): Promise<{ authTime: string }>;
}

export interface PhoneOtpVerifier {
  clear(): void;
}

/**
 * Thin injectable seam over Firebase Auth so unit tests never touch real
 * reCAPTCHA, SMS delivery or the live Firebase project.
 */
export interface PhoneOtpAdapter {
  getCurrentUser(): PhoneChangeFirebaseUser | null | Promise<PhoneChangeFirebaseUser | null>;
  createVerifier(container: string | HTMLElement): PhoneOtpVerifier | Promise<PhoneOtpVerifier>;
  verifyPhoneNumber(phoneE164: string, verifier: PhoneOtpVerifier): Promise<string>;
  buildCredential(verificationId: string, code: string): PhoneAuthCredential;
  updatePhoneNumber(user: PhoneChangeFirebaseUser, credential: PhoneAuthCredential): Promise<void>;
  reauthenticateWithCredential(
    user: PhoneChangeFirebaseUser,
    credential: PhoneAuthCredential,
  ): Promise<unknown>;
}

export type PhoneOtpStepHint = "phone" | "otp" | "reauth" | "confirm_retry";

export type PhoneOtpOutcome =
  | { status: "otp_sent"; phoneE164: string }
  | { status: "new_otp_resent"; phoneE164: string; message: string }
  | {
      status: "reauth_required";
      phoneE164: string;
      currentPhoneE164: string;
      message: string;
    }
  | { status: "completed"; phoneE164: string }
  | {
      status: "error";
      code: string;
      message: string;
      retryable: boolean;
      /** Where the UI should land so the next action is always valid. */
      stepHint?: PhoneOtpStepHint;
    };

/** Minimal interface `PhoneChangeModal` depends on (easy to stub in UI tests). */
export interface PhoneOtpChangeServiceApi {
  startNewPhoneOtp(input: string): Promise<PhoneOtpOutcome>;
  verifyOtpAndUpdatePhone(code: string): Promise<PhoneOtpOutcome>;
  resendNewPhoneOtp(): Promise<PhoneOtpOutcome>;
  cancel(): void;
}

export interface MappedPhoneOtpError {
  code: string;
  message: string;
  retryable: boolean;
  firebaseCode?: string;
}

/** Curated, PII-free customer copy — never surfaces a raw Firebase message. */
export function mapPhoneChangeOtpError(error: unknown): MappedPhoneOtpError {
  const raw = firebaseAuthCode(error);
  switch (raw) {
    case "auth/invalid-verification-code":
      return {
        code: "AUTH_INVALID_CODE",
        message: "Incorrect OTP — please try again.",
        retryable: true,
        firebaseCode: raw,
      };
    case "auth/code-expired":
    case "auth/invalid-verification-id":
      return {
        code: "AUTH_CODE_EXPIRED",
        message: "OTP expired — tap Resend to get a new code.",
        retryable: true,
        firebaseCode: raw,
      };
    case "auth/phone-number-already-exists":
    case "auth/credential-already-in-use":
      return {
        code: "PHONE_NUMBER_IN_USE",
        message: PHONE_IN_USE_MESSAGE,
        retryable: false,
        firebaseCode: raw,
      };
    case "auth/too-many-requests":
    case "auth/quota-exceeded":
      return {
        code: "AUTH_TOO_MANY_REQUESTS",
        message: "Too many attempts — please try again later.",
        retryable: true,
        firebaseCode: raw,
      };
    case "auth/invalid-phone-number":
    case "auth/missing-phone-number":
      return {
        code: "INVALID_PHONE",
        message: "Enter a valid 10-digit mobile number.",
        retryable: false,
        firebaseCode: raw,
      };
    case "auth/network-request-failed":
      return {
        code: "AUTH_NETWORK",
        message: "We couldn't reach the verification service. Check your connection and try again.",
        retryable: true,
        firebaseCode: raw,
      };
    case "auth/requires-recent-login":
      return {
        code: "REAUTH_REQUIRED",
        message: "For your security, confirm your current number before changing it.",
        retryable: true,
        firebaseCode: raw,
      };
    case "auth/captcha-check-failed":
    case "auth/invalid-app-credential":
    case "auth/missing-app-credential":
      return {
        code: "RECAPTCHA_FAILED",
        message: "Verification check failed. Please try again.",
        retryable: true,
        firebaseCode: raw,
      };
    default:
      return {
        code: "PHONE_CHANGE_FAILED",
        message: "We couldn't update your phone number. Please try again.",
        retryable: true,
      };
  }
}

function errorOutcome(
  code: string,
  message: string,
  retryable = false,
  stepHint?: PhoneOtpStepHint,
): PhoneOtpOutcome {
  return {
    status: "error",
    code,
    message,
    retryable,
    ...(stepHint ? { stepHint } : {}),
  };
}

function mappedOutcome(mapped: MappedPhoneOtpError, stepHint?: PhoneOtpStepHint): PhoneOtpOutcome {
  return errorOutcome(mapped.code, mapped.message, mapped.retryable, stepHint);
}

function cancelledOutcome(): PhoneOtpOutcome {
  return errorOutcome("CANCELLED", "Phone verification was cancelled.", false);
}

function safeClearVerifier(verifier: PhoneOtpVerifier | null): void {
  if (!verifier) return;
  try {
    verifier.clear();
  } catch {
    // Clearing a torn-down widget must never break retry/cancel.
  }
}

type ActiveChallenge =
  | { kind: "new"; phoneE164: string; verificationId: string; verifier: PhoneOtpVerifier }
  | {
      kind: "reauth";
      newPhoneE164: string;
      currentPhoneE164: string;
      verificationId: string;
      verifier: PhoneOtpVerifier;
    }
  | { kind: "confirm_retry"; phoneE164: string };

export interface PhoneOtpChangeServiceOptions {
  adapter?: PhoneOtpAdapter;
  containerId?: string;
  container?: HTMLElement | null;
  confirmOnServer?: (
    newPhone: string,
    idempotencyKey: string,
  ) => Promise<ApiResult<PhoneChangeConfirmResult>>;
  idempotencyKeyFactory?: () => string;
  now?: () => number;
}

/** Default adapter: real `firebase/auth` SDK + lazily resolved Firebase app auth. */
export function createDefaultPhoneOtpAdapter(): PhoneOtpAdapter {
  const loadAuth = async () => (await import("@/core/config/firebase")).auth;
  return {
    async getCurrentUser() {
      const auth = await loadAuth();
      return auth.currentUser;
    },
    async createVerifier(container) {
      const auth = await loadAuth();
      const target: string | HTMLElement =
        typeof container === "string"
          ? (typeof document !== "undefined" &&
              (document.getElementById(container) ?? undefined)) ||
            container
          : container;
      return new RecaptchaVerifier(auth, target, {
        size: "invisible",
        callback: () => {
          // Invisible token resolved; PhoneAuthProvider.verifyPhoneNumber runs it.
        },
        "expired-callback": () => {
          // Every send uses a fresh verifier, so an expired widget is discarded.
        },
        "error-callback": () => {
          // Failure surfaces via the verifyPhoneNumber promise rejection.
        },
      });
    },
    async verifyPhoneNumber(phoneE164, verifier) {
      const auth = await loadAuth();
      const provider = new PhoneAuthProvider(auth);
      return provider.verifyPhoneNumber(phoneE164, verifier as unknown as ApplicationVerifier);
    },
    buildCredential(verificationId, code) {
      return PhoneAuthProvider.credential(verificationId, code);
    },
    async updatePhoneNumber(user, credential) {
      await sdkUpdatePhoneNumber(user as unknown as User, credential);
    },
    async reauthenticateWithCredential(user, credential) {
      await sdkReauthenticateWithCredential(user as unknown as User, credential);
    },
  };
}

export class PhoneOtpChangeService implements PhoneOtpChangeServiceApi {
  private readonly adapter: PhoneOtpAdapter;
  private readonly containerId: string;
  private readonly container: HTMLElement | null | undefined;
  private readonly confirmOnServer: NonNullable<PhoneOtpChangeServiceOptions["confirmOnServer"]>;
  private readonly idempotencyKeyFactory: () => string;
  private readonly now: () => number;

  private challenge: ActiveChallenge | null = null;
  private targetPhoneE164: string | null = null;
  private idempotencyKey: string | null = null;
  private resendAvailableAt = 0;
  private generation = 0;
  private uidAtStart: string | null = null;

  constructor(options: PhoneOtpChangeServiceOptions = {}) {
    this.adapter = options.adapter ?? createDefaultPhoneOtpAdapter();
    this.containerId = options.containerId ?? PHONE_CHANGE_RECAPTCHA_CONTAINER_ID;
    this.container = options.container;
    this.confirmOnServer =
      options.confirmOnServer ??
      (async (newPhone, idempotencyKey) => {
        const { profileService } = await import("./profileService");
        return profileService.confirmPhoneChange(newPhone, idempotencyKey);
      });
    this.idempotencyKeyFactory = options.idempotencyKeyFactory ?? createPhoneOtpIdempotencyKey;
    this.now = options.now ?? (() => Date.now());
  }

  getResendAvailableAt(): number {
    return this.resendAvailableAt;
  }

  /** Drops any active challenge/verifier and invalidates in-flight async steps. */
  cancel(): void {
    this.generation += 1;
    this.discardChallengeVerifier();
    this.challenge = null;
    this.targetPhoneE164 = null;
    this.idempotencyKey = null;
    this.uidAtStart = null;
    this.resendAvailableAt = 0;
  }

  private discardChallengeVerifier(): void {
    if (this.challenge && "verifier" in this.challenge) {
      safeClearVerifier(this.challenge.verifier);
    }
  }

  private isGenerationCurrent(gen: number): boolean {
    return this.generation === gen;
  }

  private containerTarget(): string | HTMLElement {
    return this.container ?? this.containerId;
  }

  private async isRecentAuthStale(user: PhoneChangeFirebaseUser): Promise<boolean> {
    if (typeof user.getIdTokenResult !== "function") return false;
    try {
      const result = await user.getIdTokenResult();
      const authTimeMs = Date.parse(result?.authTime ?? "");
      if (!Number.isFinite(authTimeMs)) return false;
      return this.now() - authTimeMs > RECENT_AUTH_MAX_AGE_MS;
    } catch {
      // If inspection fails, let updatePhoneNumber enforce recency and fall back.
      return false;
    }
  }

  private async currentUserMatchesSession(): Promise<PhoneChangeFirebaseUser | null> {
    const user = await this.adapter.getCurrentUser();
    if (!user) return null;
    if (this.uidAtStart && user.uid !== this.uidAtStart) return null;
    return user;
  }

  private async sendNewPhoneChallenge(phoneE164: string, gen: number): Promise<PhoneOtpOutcome> {
    this.discardChallengeVerifier();
    this.challenge = null;

    let verifier: PhoneOtpVerifier;
    try {
      verifier = await this.adapter.createVerifier(this.containerTarget());
    } catch {
      return errorOutcome(
        "RECAPTCHA_UNAVAILABLE",
        "Verification check failed to load. Please refresh and try again.",
        true,
        "phone",
      );
    }
    if (!this.isGenerationCurrent(gen)) {
      safeClearVerifier(verifier);
      return cancelledOutcome();
    }

    try {
      const verificationId = await this.adapter.verifyPhoneNumber(phoneE164, verifier);
      if (!this.isGenerationCurrent(gen)) {
        safeClearVerifier(verifier);
        return cancelledOutcome();
      }
      this.challenge = { kind: "new", phoneE164, verificationId, verifier };
      this.targetPhoneE164 = phoneE164;
      this.resendAvailableAt = this.now() + PHONE_OTP_RESEND_COOLDOWN_MS;
      return { status: "otp_sent", phoneE164 };
    } catch (err: unknown) {
      safeClearVerifier(verifier);
      if (!this.isGenerationCurrent(gen)) return cancelledOutcome();
      return mappedOutcome(mapPhoneChangeOtpError(err), "phone");
    }
  }

  private async beginReauthOtp(
    newPhoneE164: string,
    currentPhoneE164: string,
    gen: number,
    message: string,
  ): Promise<PhoneOtpOutcome> {
    this.discardChallengeVerifier();
    this.challenge = null;

    let verifier: PhoneOtpVerifier;
    try {
      verifier = await this.adapter.createVerifier(this.containerTarget());
    } catch {
      return errorOutcome(
        "RECAPTCHA_UNAVAILABLE",
        "Verification check failed to load. Please refresh and try again.",
        true,
        "phone",
      );
    }
    if (!this.isGenerationCurrent(gen)) {
      safeClearVerifier(verifier);
      return cancelledOutcome();
    }

    try {
      const verificationId = await this.adapter.verifyPhoneNumber(currentPhoneE164, verifier);
      if (!this.isGenerationCurrent(gen)) {
        safeClearVerifier(verifier);
        return cancelledOutcome();
      }
      this.challenge = {
        kind: "reauth",
        newPhoneE164,
        currentPhoneE164,
        verificationId,
        verifier,
      };
      this.targetPhoneE164 = newPhoneE164;
      this.resendAvailableAt = this.now() + PHONE_OTP_RESEND_COOLDOWN_MS;
      return { status: "reauth_required", phoneE164: newPhoneE164, currentPhoneE164, message };
    } catch (err: unknown) {
      safeClearVerifier(verifier);
      if (!this.isGenerationCurrent(gen)) return cancelledOutcome();
      return mappedOutcome(mapPhoneChangeOtpError(err), "phone");
    }
  }

  /** Step 1: validate the new number and send a Firebase OTP to it (or reauth first). */
  async startNewPhoneOtp(input: string): Promise<PhoneOtpOutcome> {
    this.cancel();
    const gen = this.generation;
    const e164 = normalizePhoneChangeE164(input);
    if (!e164) {
      return errorOutcome("INVALID_PHONE", "Enter a valid 10-digit mobile number.", false);
    }

    const user = await this.adapter.getCurrentUser();
    if (!this.isGenerationCurrent(gen)) return cancelledOutcome();
    if (!user) {
      return errorOutcome(
        "UNAUTHORIZED",
        "Please sign in again to change your phone number.",
        false,
      );
    }
    const currentE164 = user.phoneNumber ? normalizePhoneChangeE164(user.phoneNumber) : null;
    if (currentE164 && currentE164 === e164) {
      return errorOutcome(
        "PHONE_UNCHANGED",
        "That phone number is already linked to your account.",
        false,
      );
    }

    this.uidAtStart = user.uid;
    this.targetPhoneE164 = e164;
    this.idempotencyKey = this.idempotencyKeyFactory();

    if (currentE164 && (await this.isRecentAuthStale(user))) {
      if (!this.isGenerationCurrent(gen)) return cancelledOutcome();
      return this.beginReauthOtp(
        e164,
        currentE164,
        gen,
        "For your security, confirm your current number before we send a code to your new number.",
      );
    }

    return this.sendNewPhoneChallenge(e164, gen);
  }

  /**
   * Step 2 (and any follow-up OTP step). Depending on current challenge kind:
   * - `new`: verifies new-phone OTP via `updatePhoneNumber`, force-refreshes the
   *   ID token and confirms on the server.
   * - `reauth`: reauthenticates on current phone with a fresh credential, then
   *   automatically sends a brand-new OTP to the new phone (`new_otp_resent`).
   * - `confirm_retry`: retries ONLY the idempotent server confirm with the same key.
   */
  async verifyOtpAndUpdatePhone(code: string): Promise<PhoneOtpOutcome> {
    if (this.challenge?.kind === "confirm_retry") {
      return this.runServerConfirm(this.challenge.phoneE164, this.generation);
    }

    const digits = code.replace(/\D/g, "");
    if (!/^\d{6}$/.test(digits)) {
      return errorOutcome("INVALID_OTP", "Enter the 6-digit code.", false);
    }

    const ch = this.challenge;
    if (!ch || (ch.kind !== "new" && ch.kind !== "reauth")) {
      return errorOutcome(
        "NO_CHALLENGE",
        "No active verification session. Please tap Resend or start again.",
        true,
      );
    }

    const gen = this.generation;
    const user = await this.currentUserMatchesSession();
    if (!this.isGenerationCurrent(gen)) return cancelledOutcome();
    if (!user) {
      this.cancel();
      return errorOutcome(
        "AUTH_CHANGED",
        "Your sign-in session changed. Please sign in again and retry.",
        false,
      );
    }

    if (ch.kind === "reauth") {
      let credential: PhoneAuthCredential;
      try {
        credential = this.adapter.buildCredential(ch.verificationId, digits);
      } catch (err: unknown) {
        return mappedOutcome(mapPhoneChangeOtpError(err));
      }
      try {
        await this.adapter.reauthenticateWithCredential(user, credential);
      } catch (err: unknown) {
        if (!this.isGenerationCurrent(gen)) return cancelledOutcome();
        const mapped = mapPhoneChangeOtpError(err);
        if (mapped.firebaseCode === "auth/code-expired") this.resendAvailableAt = 0;
        return mappedOutcome(mapped);
      }
      if (!this.isGenerationCurrent(gen)) return cancelledOutcome();

      // Reauth consumed its credential and verifier. Never reuse either for the
      // new number: request a completely fresh OTP challenge for newPhone.
      this.discardChallengeVerifier();
      this.challenge = null;
      try {
        await user.getIdToken(true);
      } catch {
        // updatePhoneNumber / its token refresh below still enforces a fresh token.
      }
      if (!this.isGenerationCurrent(gen)) return cancelledOutcome();

      const resent = await this.sendNewPhoneChallenge(ch.newPhoneE164, gen);
      if (resent.status === "otp_sent") {
        return {
          status: "new_otp_resent",
          phoneE164: resent.phoneE164,
          message: "Identity confirmed. Enter the new code sent to your new number.",
        };
      }
      if (resent.status === "error") {
        return { ...resent, stepHint: "phone" };
      }
      return resent;
    }

    // ch.kind === "new" — build a brand-new credential object on every attempt.
    let newCredential: PhoneAuthCredential;
    try {
      newCredential = this.adapter.buildCredential(ch.verificationId, digits);
    } catch (err: unknown) {
      return mappedOutcome(mapPhoneChangeOtpError(err));
    }

    try {
      await this.adapter.updatePhoneNumber(user, newCredential);
    } catch (err: unknown) {
      if (!this.isGenerationCurrent(gen)) return cancelledOutcome();
      const rawCode = firebaseAuthCode(err);
      if (rawCode === "auth/requires-recent-login") {
        const currentPhoneE164 = user.phoneNumber
          ? normalizePhoneChangeE164(user.phoneNumber)
          : null;
        // Discard BOTH the credential and its verificationId — never retry them.
        this.discardChallengeVerifier();
        this.challenge = null;
        if (!currentPhoneE164) {
          return errorOutcome(
            "REAUTH_REQUIRED",
            "For your security, please sign in again before changing your phone number.",
            false,
            "phone",
          );
        }
        return this.beginReauthOtp(
          ch.phoneE164,
          currentPhoneE164,
          gen,
          "For your security, enter the code sent to your current number first.",
        );
      }
      const mapped = mapPhoneChangeOtpError(err);
      if (mapped.firebaseCode === "auth/code-expired") {
        // Allow an immediate Resend once the code is known to be expired.
        this.resendAvailableAt = 0;
      }
      return mappedOutcome(mapped);
    }

    // OTP consumed and Auth phone updated — the reCAPTCHA verifier is done.
    this.discardChallengeVerifier();
    this.challenge = { kind: "confirm_retry", phoneE164: ch.phoneE164 };

    try {
      await user.getIdToken(true);
    } catch (err: unknown) {
      if (!this.isGenerationCurrent(gen)) return cancelledOutcome();
      return {
        ...mappedOutcome(mapPhoneChangeOtpError(err), "confirm_retry"),
      };
    }
    if (!this.isGenerationCurrent(gen)) return cancelledOutcome();

    return this.runServerConfirm(ch.phoneE164, gen);
  }

  /** Retries only the server confirm leg (idempotency key preserved). */
  async retryPendingConfirmation(): Promise<PhoneOtpOutcome> {
    if (this.challenge?.kind !== "confirm_retry") {
      return errorOutcome("NO_CHALLENGE", "There is no pending phone update to confirm.", false);
    }
    return this.runServerConfirm(this.challenge.phoneE164, this.generation);
  }

  private async runServerConfirm(phoneE164: string, gen: number): Promise<PhoneOtpOutcome> {
    const key = this.idempotencyKey ?? (this.idempotencyKey = this.idempotencyKeyFactory());
    let res: ApiResult<PhoneChangeConfirmResult>;
    try {
      res = await this.confirmOnServer(phoneE164, key);
    } catch (err: unknown) {
      if (!this.isGenerationCurrent(gen)) return cancelledOutcome();
      this.challenge = { kind: "confirm_retry", phoneE164 };
      return { ...mappedOutcome(mapPhoneChangeOtpError(err), "confirm_retry") };
    }
    if (!this.isGenerationCurrent(gen)) return cancelledOutcome();

    if (!res.success) {
      this.challenge = { kind: "confirm_retry", phoneE164 };
      this.resendAvailableAt = 0;
      return errorOutcome(
        res.error.code,
        res.error.message,
        res.error.retryable ?? true,
        "confirm_retry",
      );
    }

    const confirmedPhone = res.data.phone || phoneE164;
    this.cancel();
    return { status: "completed", phoneE164: confirmedPhone };
  }

  /**
   * Resends an OTP with a brand-new `RecaptchaVerifier` and fresh `verificationId`
   * (clears the old verifier first). In the reauth sub-flow this resends the
   * current-number OTP; otherwise it resends the new-number OTP. Enforces 30s cooldown.
   */
  async resendNewPhoneOtp(): Promise<PhoneOtpOutcome> {
    const remainingMs = this.resendAvailableAt - this.now();
    if (remainingMs > 0) {
      const seconds = Math.ceil(remainingMs / 1000);
      return errorOutcome(
        "AUTH_OTP_COOLDOWN",
        `Please wait ${seconds}s before requesting a new code.`,
        false,
      );
    }

    const gen = this.generation;
    if (this.challenge?.kind === "reauth") {
      const ch = this.challenge;
      return this.beginReauthOtp(
        ch.newPhoneE164,
        ch.currentPhoneE164,
        gen,
        "A new code has been sent to your current number.",
      );
    }

    const target =
      (this.challenge?.kind === "new" ? this.challenge.phoneE164 : null) ?? this.targetPhoneE164;
    if (!target) {
      return errorOutcome("NO_CHALLENGE", "Enter your new mobile number first.", false, "phone");
    }
    if (!this.idempotencyKey) this.idempotencyKey = this.idempotencyKeyFactory();
    return this.sendNewPhoneChallenge(target, gen);
  }

  /** Alias matching generic resend callers. */
  resendOtp(): Promise<PhoneOtpOutcome> {
    return this.resendNewPhoneOtp();
  }
}

export function createPhoneOtpChangeService(
  options?: PhoneOtpChangeServiceOptions,
): PhoneOtpChangeService {
  return new PhoneOtpChangeService(options);
}
