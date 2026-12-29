import { create } from "zustand";
import { authRepository, type AuthRepository } from "@/features/auth/repositories/AuthRepository";
import type { AuthSessionRef } from "@/features/auth/services/authService";
import { authService } from "@/features/auth/services/authService";
import { authAttempts } from "@/features/auth/state/authAttempts";
import { isJwtExpired } from "@/features/auth/utils/validators";
import { DEFAULT_DELIVERY_METHOD } from "@/features/auth/utils/validators";
import { authCopy, type AuthFlowId } from "@/features/auth/utils/authErrors";
import { secureStorage, SECURE_KEYS, scrubLegacyWebTokens } from "@/core/storage/secureStorage";
import { auth as firebaseAuth } from "@/core/config/firebase";
import { logger } from "@/core/logging/logger";
import { useProfileStore } from "@/features/profile/state/profileStore";
import { profileRepository } from "@/features/profile/repositories/ProfileRepository";
import {
  configureAuthUidSource,
  onAuthUidChange,
  purgeScopedLocalCaches,
  retryPendingPurgeOnBoot,
  writePendingPurge,
} from "@/features/auth/utils/scopedPersistence";
import { fail } from "@/core/network/http";

/** Authored copy for a dead session — shown on the login screen (allow-listed in userMessages). */
export const SESSION_EXPIRED_ERROR = "Your session expired. Please sign in again.";

const SESSION_EXPIRED_NOTICE_KEY = "burgonomics.session_expired_notice";

/**
 * Durable marker of the last AUTHENTICATED uid (a uid string only, no PII). A
 * guest cold boot uses it to notice that an authenticated identity ended
 * WITHOUT the app-observed sign-out path (session revoked server-side, refresh
 * token gone, crash, partially cleared site data). In that case the previous
 * account's Firestore IndexedDB cache can still exist on the device and a
 * later sign-in by another account could read it offline. The observed exit
 * paths clear the marker after a successful cache clear.
 */
const LAST_AUTH_UID_KEY = "burg.last_auth_uid";

function readLastAuthUid(): string | null {
  try {
    if (typeof window === "undefined") return null;
    const value = window.localStorage.getItem(LAST_AUTH_UID_KEY);
    return typeof value === "string" && value.trim() ? value : null;
  } catch {
    return null;
  }
}

function writeLastAuthUid(uid: string | null): void {
  try {
    if (typeof window === "undefined") return;
    if (uid) window.localStorage.setItem(LAST_AUTH_UID_KEY, uid);
    else window.localStorage.removeItem(LAST_AUTH_UID_KEY);
  } catch {
    // Marker is best-effort; a blocked/quota-exhausted store just skips it.
  }
}

/** One-shot notice restored after a persistent-cache clear reload on expiry. */
function restoreSessionExpiredNotice(): string | null {
  try {
    if (typeof sessionStorage === "undefined") return null;
    if (sessionStorage.getItem(SESSION_EXPIRED_NOTICE_KEY) === "1") {
      sessionStorage.removeItem(SESSION_EXPIRED_NOTICE_KEY);
      return SESSION_EXPIRED_ERROR;
    }
  } catch {
    /* storage unavailable — no notice */
  }
  return null;
}

/**
 * Module-level latch so concurrent logout/expiry calls (or guest-boot recovery
 * racing an exit) cannot fire `window.location.reload()` more than once in one
 * JS context. Reset by `__resetFirestoreCacheReloadGuardForTests` in tests.
 */
let reloadTriggered = false;

/**
 * sessionStorage guard (survives a same-tab reload, unlike module state) that
 * caps cold-boot guest cache-recovery reloads at ONE per tab session when
 * `terminate` succeeded but another tab still blocks the IndexedDB clear.
 */
const GUEST_CACHE_RELOAD_GUARD_KEY = "burgonomics.fs_guest_cache_reload";

export function __resetFirestoreCacheReloadGuardForTests(): void {
  // Module-scoped latch only: the sessionStorage guard intentionally models a
  // same-tab session so tests simulating a reload keep it (tests install a
  // fresh sessionStorage stub per test for isolation).
  reloadTriggered = false;
}

function reloadPageOnce(): void {
  if (reloadTriggered) return;
  if (typeof window !== "undefined" && typeof window.location?.reload === "function") {
    reloadTriggered = true;
    window.location.reload();
  }
}

function parseCacheClearResult(result: unknown): { cleared: boolean; terminated: boolean } {
  if (result && typeof result === "object") {
    const r = result as { cleared?: unknown; terminated?: unknown };
    return { cleared: r.cleared === true, terminated: r.terminated === true };
  }
  // Backward compatibility with boolean-returning test doubles / wrappers.
  const legacyCleared = result === true;
  return { cleared: legacyCleared, terminated: legacyCleared };
}

function readGuestCacheReloadGuard(): boolean {
  try {
    return (
      typeof sessionStorage !== "undefined" &&
      sessionStorage.getItem(GUEST_CACHE_RELOAD_GUARD_KEY) === "1"
    );
  } catch {
    return false;
  }
}

function writeGuestCacheReloadGuard(value: boolean): void {
  try {
    if (typeof sessionStorage === "undefined") return;
    if (value) sessionStorage.setItem(GUEST_CACHE_RELOAD_GUARD_KEY, "1");
    else sessionStorage.removeItem(GUEST_CACHE_RELOAD_GUARD_KEY);
  } catch {
    /* best-effort */
  }
}

/**
 * Purge the per-device Firestore persistent cache when a signed-in identity
 * ends (logout, expiry, deletion). Terminating the client makes the module
 * `db` unusable, so ANY termination reloads the page (even when another tab
 * blocks the IndexedDB clear — cold-boot guest recovery retries that on the
 * next boot); memory-cache/test environments do not terminate and keep the
 * current SPA session untouched.
 */
async function clearPersistentFirestoreCacheAfterIdentityExit(options?: {
  expiredNotice?: boolean;
}): Promise<void> {
  try {
    if (options?.expiredNotice && typeof sessionStorage !== "undefined") {
      try {
        sessionStorage.setItem(SESSION_EXPIRED_NOTICE_KEY, "1");
      } catch {
        /* notice is best-effort */
      }
    }
    const mod: any = await import("@/core/config/firebase");
    const clear = mod?.clearPersistentFirestoreCache;
    if (typeof clear !== "function") {
      writeLastAuthUid(null);
      return;
    }
    const { cleared, terminated } = parseCacheClearResult(await clear());
    if (cleared) {
      // The persistent cache is gone: drop the marker so the reload's guest
      // boot does not start ANOTHER recovery pass (and never loops).
      writeLastAuthUid(null);
      writeGuestCacheReloadGuard(false);
      reloadPageOnce();
    } else if (terminated) {
      // `terminate(db)` ran but IndexedDB clear failed (another same-origin tab
      // holds it open): leaving this SPA alive leaves `db` dead. Reload into a
      // fresh Firestore client and KEEP `burg.last_auth_uid` so guest boot runs
      // `recoverPreviousAccountCacheOnGuestBoot` for the on-disk cache.
      reloadPageOnce();
    } else if (mod?.firestoreCacheKind !== "persistent") {
      // Nothing to clear on this device (memory cache / non-browser): the
      // marker has no meaning any more.
      writeLastAuthUid(null);
    }
  } catch {
    /* never block sign-out/expiry cleanup on cache purge */
  }
}

/**
 * Guest cold boot after an UNOBSERVED identity exit (revoked session, lost
 * refresh token, crash): the app never ran its sign-out path, so the previous
 * account's persistent Firestore cache can still hold that account's
 * documents. Clear it once, then reload (the terminated client is unusable).
 * A failed clear keeps the marker, so the next boot retries instead of
 * silently leaving the cache in place.
 */
async function recoverPreviousAccountCacheOnGuestBoot(): Promise<void> {
  if (!readLastAuthUid()) return;
  try {
    const mod: any = await import("@/core/config/firebase");
    if (mod?.firestoreCacheKind !== "persistent") {
      writeLastAuthUid(null);
      return;
    }
    const clear = mod?.clearPersistentFirestoreCache;
    if (typeof clear !== "function") {
      writeLastAuthUid(null);
      return;
    }
    const { cleared, terminated } = parseCacheClearResult(await clear());
    if (cleared) {
      writeLastAuthUid(null);
      writeGuestCacheReloadGuard(false);
      reloadPageOnce();
      return;
    }
    if (terminated && !readGuestCacheReloadGuard()) {
      // This fresh page's client was just terminated, so reload once for a
      // live `db`; the sessionStorage guard prevents an infinite reload loop
      // while another tab keeps IndexedDB locked. Marker stays for next boot.
      writeGuestCacheReloadGuard(true);
      reloadPageOnce();
    }
  } catch {
    // Keep the marker: the next boot retries the clear.
  }
}

function guestExitPatch(): Pick<AuthState, "status" | "isBootstrapped"> & { error?: string } {
  const expiredNotice = restoreSessionExpiredNotice();
  return expiredNotice
    ? { status: "session_expired", isBootstrapped: true, error: expiredNotice }
    : { status: "guest", isBootstrapped: true };
}

export type AuthStatus =
  | "idle" // initial, pre-bootstrap
  | "guest" // browsing without an account (default post-bootstrap)
  | "unauthenticated" // explicitly signed out, transient (login flow entered)
  | "authenticating" // requesting OTP
  | "otp_sent" // awaiting user code entry
  | "verifying" // verifying OTP
  | "authenticated"
  | "session_expired"
  | "error";

export interface AuthUser {
  id: string;
  phone: string;
  name?: string;
}

interface OtpChallenge {
  /** Kept for repository/legacy compatibility; handle-scoped callers use `handle`. */
  otpToken: string;
  /** Opaque ChallengeHandle minted for this attempt (P-54); falls back to otpToken. */
  handle?: string;
  flow?: AuthFlowId;
  hostId?: string;
  /** `authAttempts` intent epoch captured when this attempt's request started. */
  intentEpoch?: number;
  phone: string;
  requestedAt: number;
  resendAfterSec: number;
  code?: string;
  deliveryMethod?: "whatsapp" | "sms";
}

interface AuthState {
  status: AuthStatus;
  user: AuthUser | null;
  accessToken: string | null;
  refreshToken: string | null;
  challenge: OtpChallenge | null;
  isBootstrapped: boolean;
  error: string | null;

  // Actions
  bootstrap: (
    sessionProbe?: () => Promise<string | null>,
    /** Test seam for the live-session rebuild (web token persistence). */
    liveSessionProbe?: () => Promise<LiveFirebaseSession | null>,
  ) => Promise<void>;
  requestOtp: (
    phone: string,
    deliveryMethod?: "whatsapp" | "sms",
    otpToken?: string,
    /** Which mounted reCAPTCHA host owns this attempt (default: login). */
    flow?: AuthFlowId,
  ) => Promise<{ ok: boolean; error?: string }>;
  /** `verifyOtp(code)` or flow-scoped `verifyOtp(flow, handle, code)`. */
  verifyOtp: (
    codeOrFlow: string,
    handle?: string,
    otpCode?: string,
  ) => Promise<{ ok: boolean; error?: string }>;
  resendOtp: (flow?: AuthFlowId) => Promise<{ ok: boolean; error?: string }>;
  /** Transfer the active challenge's flow ownership to a mounted screen (no SMS). */
  adoptChallenge: (toFlow: AuthFlowId, handle: string) => { ok: boolean; code?: string };
  changePhone: () => void;
  logout: (options?: { purgeLocalCaches?: boolean }) => Promise<void>;
  /**
   * C10 (session 20261129): local-only session expiry, driven by Firebase Auth
   * reporting that the live user is gone (revoked refresh token, disabled
   * account, sign-out in another tab). Unlike `logout()` this never calls the
   * server - the session is already dead. Idempotent, and fenced by
   * `identityEpoch` so a newer login is never clobbered. Returns true only when
   * this call was the one that expired the session.
   */
  expireSession: (reason?: { uid?: string | null }) => Promise<boolean>;
  clearError: () => void;
}

/**
 * Session persistence goes through `secureStorage` (see
 * shared/services/secureStorage.ts) so the swap to native Keychain /
 * Keystore is a single-file change. We deliberately do NOT use
 * Zustand's `persist` middleware here because tokens must round-trip
 * through the secure abstraction, not raw `localStorage`.
 */

/**
 * Live Firebase uid, or null when no Firebase session exists. Single seam
 * for the bootstrap trust gate — injectable in tests (module-mock
 * interception is importer-dependent and cannot pin this gate; see Loop 9).
 */
export async function getFirebaseSessionUid(): Promise<string | null> {
  try {
    await firebaseAuth.authStateReady();
  } catch {
    // authStateReady failure — fall through to the currentUser check.
  }
  return firebaseAuth.currentUser?.uid ?? null;
}

/** A session rebuilt from the LIVE Firebase user (web token-persistence seam). */
export interface LiveFirebaseSession {
  uid: string;
  phone: string;
  name?: string;
  accessToken: string;
  refreshToken: string;
}

/**
 * A6/A3-c11 item 5: on WEB the app no longer writes Firebase tokens to
 * plaintext `localStorage` — Firebase Auth's own IndexedDB persistence owns the
 * durable session, and `bootstrap` rebuilds the in-app session from the live
 * Firebase user. Returns null when there is no live session to rebuild from, so
 * a stolen localStorage copy can never be turned into a session.
 */
export async function getFirebaseSessionUser(): Promise<LiveFirebaseSession | null> {
  try {
    await firebaseAuth.authStateReady();
  } catch {
    // authStateReady failure — fall through to the currentUser check.
  }
  const current = firebaseAuth.currentUser;
  if (!current?.uid) return null;
  try {
    const accessToken = await current.getIdToken();
    if (!accessToken) return null;
    return {
      uid: current.uid,
      phone: current.phoneNumber ?? "",
      ...(current.displayName ? { name: current.displayName } : {}),
      accessToken,
      refreshToken: current.refreshToken ?? "",
    };
  } catch {
    return null;
  }
}

/**
 * Session persistence runs through one queue.
 *
 * Persist, release and clear are read-modify-write sequences. Interleaving two
 * of them lets an ownership check pass, then a newer login write, then the
 * older cleanup delete the newer tokens. Serializing removes that window.
 */
let sessionStorageQueue: Promise<unknown> = Promise.resolve();

function withSessionStorageLock<T>(operation: () => Promise<T>): Promise<T> {
  const run = sessionStorageQueue.then(operation, operation);
  sessionStorageQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** Callers must already hold `withSessionStorageLock`. */
async function persistSessionLocked(user: AuthUser, accessToken: string, refreshToken: string) {
  await Promise.all([
    secureStorage.set(SECURE_KEYS.ACCESS_TOKEN, accessToken),
    secureStorage.set(SECURE_KEYS.REFRESH_TOKEN, refreshToken),
    secureStorage.set(SECURE_KEYS.USER, JSON.stringify(user)),
  ]);
}

/** Callers must already hold `withSessionStorageLock`. */
async function clearPersistedSessionLocked() {
  await Promise.all([
    secureStorage.remove(SECURE_KEYS.ACCESS_TOKEN),
    secureStorage.remove(SECURE_KEYS.REFRESH_TOKEN),
    secureStorage.remove(SECURE_KEYS.USER),
  ]);
}

function persistSession(user: AuthUser, accessToken: string, refreshToken: string) {
  return withSessionStorageLock(() => persistSessionLocked(user, accessToken, refreshToken));
}

function clearPersistedSession() {
  return withSessionStorageLock(() => clearPersistedSessionLocked());
}

/**
 * CUS-05 — hard cap on the pre-sign-out FCM unlink. The unregister call needs
 * the CURRENT auth token, so it must finish before `auth.signOut()` tears the
 * session down (it used to be fire-and-forget and raced the sign-out, losing
 * the token and leaving the device linked to the account that just left).
 * A dead network must never trap the user in a signed-in state, so sign-out
 * proceeds after this many ms regardless of the unlink result.
 *
 * Notification modules are imported dynamically so `notificationsService` and
 * `pushNotifications` stay off the initial staging boot closure.
 */
export const DEVICE_UNLINK_TIMEOUT_MS = 2_000;

/**
 * Unlinks the device token from `userId` before credentials are dropped,
 * bounded by {@link DEVICE_UNLINK_TIMEOUT_MS}. Never throws and never rejects:
 * failing to unregister is logged and sign-out still completes.
 */
async function unlinkDeviceTokenBeforeSignOut(userId?: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timerPromise = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => {
        logger.warn("auth.device_unlink_failed", { message: "unlink timed out" });
        resolve("timeout");
      }, DEVICE_UNLINK_TIMEOUT_MS);
    });
    const [{ notificationsService }, pushMod] = await Promise.all([
      import("@/features/notifications/services/notificationsService"),
      import("@/shared/platform/pushNotifications").catch(() => null),
    ]);
    const token = pushMod?.getCachedDeviceToken?.() ?? null;
    const outcome = await Promise.race([
      Promise.resolve(notificationsService.unlinkUserFromDeviceToken(userId)).catch(
        (e: unknown) => {
          logger.warn("auth.device_unlink_failed", {
            message: e instanceof Error ? e.message : String(e),
          });
          return "failed" as const;
        },
      ),
      timerPromise,
    ]);
    // A failed or timed-out unlink must not lose the token silently: keep a
    // bounded retry record plus a retry-only secure copy (contract F3/B2).
    if (userId && token && (outcome === "failed" || outcome === "timeout")) {
      const { writePendingUnlink } =
        await import("@/features/notifications/services/pendingUnlink");
      await writePendingUnlink({ uid: userId, token, reason: outcome });
      pushMod?.clearCachedDeviceToken?.();
    }
  } catch (e: unknown) {
    logger.warn("auth.device_unlink_failed", {
      message: e instanceof Error ? e.message : String(e),
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Repository resolution seam.
 *
 * Production resolves the singleton. Race/epoch tests inject a synthetic
 * `AuthRepository` here so they can control resolution order without booting
 * Firebase Auth (module mocking of `@/core/config/firebase` proved
 * importer-dependent in this repo — see tests/auth.bootstrap.test.ts).
 */
let authRepositoryOverride: AuthRepository | null = null;

/**
 * Test-runtime check that does not trust DEV alone: a suite may set
 * `PROD`/`DEV` explicitly, so VITEST/MODE/NODE_ENV decide.
 */
function isTestRuntime(): boolean {
  const env = (import.meta as { env?: Record<string, unknown> }).env;
  if (!env) return false;
  return (
    env.VITEST === true || env.VITEST === "true" || env.MODE === "test" || env.NODE_ENV === "test"
  );
}

export function __setAuthRepositoryForTests(next: AuthRepository | null): void {
  if (!isTestRuntime()) return;
  authRepositoryOverride = next;
}

/**
 * Resolved per call, never cached at module init: this module participates in
 * an import cycle (cart/router -> authStore -> AuthRepository), so reading the
 * binding here — after all modules evaluate — is what keeps it defined.
 */
function repo(): AuthRepository {
  return authRepositoryOverride ?? authRepository;
}

type RequestOtpResult = Awaited<ReturnType<AuthRepository["requestOtp"]>>;
type VerifyOtpResult = Awaited<ReturnType<AuthRepository["verifyOtp"]>>;

/**
 * Challenge epoch. Bumped whenever the active challenge is abandoned
 * (changePhone, logout, or a superseding request). Async auth work captures
 * the epoch it started under and must not write state, persist tokens, or
 * report success once the epoch has moved on.
 */
let challengeEpoch = 0;

function nextChallengeEpoch(): number {
  challengeEpoch += 1;
  return challengeEpoch;
}

/**
 * Identity epoch. Bumped when the signed-in identity is abandoned (logout) or
 * replaced (a verify commits). Bootstrap captures it so a logout that lands
 * while storage/probe awaits cannot be undone by a stale bootstrap result.
 */
let identityEpoch = 0;

/** Pure read-only view of the existing identity lifetime fence (no auth logic). */
export function currentIdentityEpoch(): number {
  return identityEpoch;
}

/** Shared `authAttempts` intent epoch helpers for screens gating post-verify UI. */
export function currentAuthIntentEpoch(): number {
  return authAttempts.getIntentEpoch();
}

export function isAuthIntentEpochCurrent(epoch: number): boolean {
  return authAttempts.isIntentEpochCurrent(epoch);
}

/**
 * Removes persisted tokens only when they are still the ones this attempt
 * wrote. A newer login may have replaced them while the storage await was in
 * flight, and clearing then would sign the new user out.
 */
function releasePersistedTokensIfOwned(accessToken: string): Promise<void> {
  // Runs inside the storage lock, so the read and the delete cannot be
  // separated by a newer login's write.
  return withSessionStorageLock(async () => {
    const stored = await secureStorage.get(SECURE_KEYS.ACCESS_TOKEN);
    // Strict equality: null means someone already cleared it (or never wrote
    // it), which is NOT proof of ownership. Never delete a session we do not own.
    if (stored !== accessToken) return;
    await clearPersistedSessionLocked();
  }).catch(() => undefined);
}

/**
 * Signs out the Firebase session a cancelled verify created, but only when no
 * newer operation has claimed that identity. Never touches another user.
 */
async function discardFencedSession(sessionRef: AuthSessionRef | undefined): Promise<void> {
  if (!sessionRef) return;
  if (useAuthStore.getState().user?.id === sessionRef.uid) return;
  await repo().discardConfirmedSession(sessionRef);
}

/** Single owner for a send, so a double tap cannot burn two SMS. */
let requestInFlight: { phone: string; promise: Promise<{ ok: boolean; error?: string }> } | null =
  null;
/**
 * Single owner for a confirm, keyed by the epoch it started in. An abandoned
 * (fenced) verify must not block a new code for the rest of the session: its
 * ownership is dropped on cancel/logout/changePhone, and the transport keeps
 * its own generation guard so the orphaned confirm still cannot adopt.
 */
let verifyInFlight: { epoch: number; promise: Promise<{ ok: boolean; error?: string }> } | null =
  null;
/** Single owner for bootstrap, so guards/deep links share one session probe. */
let bootstrapInFlight: Promise<void> | null = null;

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

/**
 * F11 — RETIRED (owner decision 2026-11-20: "Loyalty no: hide coins, tiers and
 * points everywhere").
 *
 * This used to refresh the server-truth coin balance on every restore/verify
 * path so the wallet did not render a stale number. The wallet, redemption and
 * the order-confirmation credit are all gone, so the refresh had no consumer
 * and only produced a background read of a retired feature. Removed rather
 * than left firing: a balance nothing shows is not worth a request.
 */

/**
 * Push-token linking, off the critical path. A failure is REPORTED by
 * notificationsService (fail TOKEN_REGISTRATION_FAILED) — this must never
 * reject into login/checkout, so it is fire-and-forget and only logged here.
 * The boot path in shared/platform/pushNotifications re-registers the cached
 * token on the next app start.
 */
function linkDeviceTokenInBackground(uid: string): void {
  void import("@/features/notifications/services/notificationsService")
    .then(({ notificationsService }) => notificationsService.linkUserToDeviceToken(uid))
    .then(
      (res) => {
        if (!res.success) {
          logger.warn("auth.device_link_failed", {
            code: res.error.code,
            message: res.error.message,
          });
        }
      },
      (e: unknown) =>
        logger.warn("auth.device_link_failed", {
          message: e instanceof Error ? e.message : String(e),
        }),
    );
}
export const useAuthStore = create<AuthState>((set, get) => ({
  status: "idle",
  user: null,
  accessToken: null,
  refreshToken: null,
  challenge: null,
  isBootstrapped: false,
  error: null,

  async bootstrap(
    sessionProbe?: () => Promise<string | null>,
    liveSessionProbe?: () => Promise<LiveFirebaseSession | null>,
  ) {
    if (get().isBootstrapped) return;
    // Root layout, the route guard and a deep link all bootstrap on first paint.
    // Without a shared owner each pass re-read storage and re-links the device
    // token; the second pass could also overwrite the first pass's decision.
    if (bootstrapInFlight) return bootstrapInFlight;

    const run = (async () => {
      const startIdentityEpoch = identityEpoch;
      // A6/A3-c11 item 5: web tokens are no longer persisted; the live Firebase
      // session is the only way to rebuild one.
      const liveSessionProbeFn = liveSessionProbe ?? getFirebaseSessionUser;
      /** True when a logout/login superseded this pass; never restores state. */
      const stale = (): boolean => {
        if (identityEpoch === startIdentityEpoch) return false;
        set({ isBootstrapped: true });
        return true;
      };
      try {
        // Interrupted account-erasure purge (marker-first): finish it now,
        // before any persisted store rehydrates the deleted uid's rows.
        retryPendingPurgeOnBoot();
        // A6/A3-c11 item 5: any plaintext web copy of a Firebase token is
        // removed on boot before anything reads storage.
        scrubLegacyWebTokens();
        const [accessToken, refreshToken, userJson] = await Promise.all([
          secureStorage.get(SECURE_KEYS.ACCESS_TOKEN),
          secureStorage.get(SECURE_KEYS.REFRESH_TOKEN),
          secureStorage.get(SECURE_KEYS.USER),
        ]);

        if (!accessToken || !refreshToken || !userJson) {
          // A6/A3-c11 item 5: on WEB no token is persisted any more (plaintext
          // localStorage holding a refresh token is durable account takeover),
          // so an intact session has to be rebuilt from the LIVE Firebase user
          // that Firebase Auth's own persistence restored. A stolen storage copy
          // can still never be promoted: the live session is the only source.
          const live = await liveSessionProbeFn();
          if (live) {
            const liveUser: AuthUser = {
              id: live.uid,
              phone: live.phone,
              ...(live.name ? { name: live.name } : {}),
            };
            if (stale()) return;
            await persistSession(liveUser, live.accessToken, live.refreshToken);
            // Re-check after the storage await: a logout/login that landed
            // during the write must win. Release only the tokens this pass wrote.
            if (stale()) {
              await releasePersistedTokensIfOwned(live.accessToken);
              return;
            }
            useProfileStore.getState().hydrateFromAuth(liveUser);
            profileRepository.refresh().catch((e: unknown) =>
              logger.warn("auth.profile_refresh_failed", {
                message: e instanceof Error ? e.message : String(e),
              }),
            );
            linkDeviceTokenInBackground(liveUser.id);
            set({
              status: "authenticated",
              user: liveUser,
              accessToken: live.accessToken,
              refreshToken: live.refreshToken,
              isBootstrapped: true,
            });
            return;
          }
          if (stale()) return;
          // Non-auth exit: never let a previous account's persisted profile
          // survive into a guest session on this device.
          profileRepository.clearCache();
          set(guestExitPatch());
          await recoverPreviousAccountCacheOnGuestBoot();
          return;
        }

        const parsed: unknown = JSON.parse(userJson);
        // Shape-guard the persisted session: valid JSON like `"corrupt"`, `123`,
        // or `{id:"other"}` used to cast cleanly and either crash downstream or
        // orphan orders under an empty contact. Mismatch clears the session.
        const user =
          parsed &&
          typeof parsed === "object" &&
          typeof (parsed as any).id === "string" &&
          typeof (parsed as any).phone === "string"
            ? (parsed as AuthUser)
            : null;
        if (!user) {
          if (stale()) return;
          await clearPersistedSession();
          if (stale()) return;
          profileRepository.clearCache();
          set(guestExitPatch());
          await clearPersistentFirestoreCacheAfterIdentityExit();
          return;
        }

        // The persisted tokens are real Firebase tokens, so a stolen
        // localStorage copy alone must never restore a session: require a live
        // Firebase session for the SAME uid before trusting anything stored.
        const fbUid = await (sessionProbe ?? getFirebaseSessionUid)();
        if (!fbUid || fbUid !== user.id) {
          if (stale()) return;
          await clearPersistedSession();
          if (stale()) return;
          profileRepository.clearCache();
          set(guestExitPatch());
          await clearPersistentFirestoreCacheAfterIdentityExit();
          return;
        }

        if (!isJwtExpired(accessToken)) {
          // A logout that landed during the probe must win over this restore.
          if (stale()) return;
          useProfileStore.getState().hydrateFromAuth(user);
          profileRepository.refresh().catch((e: unknown) =>
            logger.warn("auth.profile_refresh_failed", {
              message: e instanceof Error ? e.message : String(e),
            }),
          );
          linkDeviceTokenInBackground(user.id);
          set({
            status: "authenticated",
            user,
            accessToken,
            refreshToken,
            isBootstrapped: true,
          });
          return;
        }

        // Try to refresh silently.
        const refreshed = await repo().refresh(refreshToken);
        if (refreshed.success) {
          // Never overwrite a newer login's persisted tokens with this stale refresh.
          if (stale()) return;
          await persistSession(user, refreshed.data.accessToken, refreshed.data.refreshToken);
          // Re-check after the storage await: release only this attempt's tokens.
          if (stale()) {
            await releasePersistedTokensIfOwned(refreshed.data.accessToken);
            return;
          }
          useProfileStore.getState().hydrateFromAuth(user);
          profileRepository.refresh().catch((e: unknown) =>
            logger.warn("auth.profile_refresh_failed", {
              message: e instanceof Error ? e.message : String(e),
            }),
          );
          // Same linking as fresh login — otherwise refreshed sessions silently
          // stop receiving order status pushes.
          linkDeviceTokenInBackground(user.id);
          set({
            status: "authenticated",
            user,
            accessToken: refreshed.data.accessToken,
            refreshToken: refreshed.data.refreshToken,
            isBootstrapped: true,
          });
        } else {
          if (stale()) return;
          await clearPersistedSession();
          if (stale()) return;
          profileRepository.clearCache();
          set({
            status: "session_expired",
            user: null,
            accessToken: null,
            refreshToken: null,
            isBootstrapped: true,
            // Authored copy so the login screen can explain WHY instead of
            // leaving the customer at an unexplained sign-in form.
            error: SESSION_EXPIRED_ERROR,
          });
          await clearPersistentFirestoreCacheAfterIdentityExit({ expiredNotice: true });
        }
      } catch {
        if (!stale()) {
          profileRepository.clearCache();
          set({ status: "guest", isBootstrapped: true });
        }
      }
    })();

    bootstrapInFlight = run;
    try {
      await run;
    } finally {
      if (bootstrapInFlight === run) bootstrapInFlight = null;
    }
  },

  async requestOtp(phone, deliveryMethod = DEFAULT_DELIVERY_METHOD, otpToken, flow) {
    // One owner per send: a double tap (or a second tab) must not burn two SMS
    // nor race two challenges into the same store slot.
    const inFlight = requestInFlight;
    if (inFlight) {
      if (inFlight.phone === phone) return inFlight.promise;
      return {
        ok: false,
        error: "A verification code is already being requested for another number.",
      };
    }

    const epoch = nextChallengeEpoch();
    // Bump the shared intentEpoch at attempt start: any verify still running
    // for an older phone/attempt immediately fails its intentEpoch re-checks.
    authAttempts.invalidateAuthAttempts("userReset");
    const intentEpoch = authAttempts.getIntentEpoch();
    const promise = (async () => {
      set({ status: "authenticating", error: null });
      let res: RequestOtpResult;
      try {
        res = flow
          ? await repo().requestOtp(phone, deliveryMethod, otpToken, flow)
          : await repo().requestOtp(phone, deliveryMethod, otpToken);
      } catch (err) {
        res = fail("AUTH_OTP_REQUEST_FAILED", messageOf(err, "Failed to send verification code."));
      }

      if (!res || !res.success) {
        const message = res?.error?.message ?? "Failed to send verification code.";
        // A failed request must drop the previous challenge on BOTH sides, or a
        // code issued for the old number stays confirmable. Gated on the epoch:
        // a superseded send must not cancel the NEWER challenge.
        if (epoch === challengeEpoch) {
          repo().cancelChallenge();
          set({ status: "error", error: message, challenge: null });
        }
        return { ok: false, error: message };
      }

      // Superseded by a newer request or invalidated (logout/changePhone) while
      // this one was in flight.
      if (epoch !== challengeEpoch || !authAttempts.isIntentEpochCurrent(intentEpoch)) {
        return { ok: false, error: "Superseded by a newer request." };
      }

      set({
        status: "otp_sent",
        challenge: {
          otpToken: res.data.otpToken,
          handle: res.data.handle ?? res.data.otpToken,
          flow: res.data.flow ?? flow ?? "login",
          ...(res.data.hostId ? { hostId: res.data.hostId } : {}),
          intentEpoch,
          phone,
          requestedAt: Date.now(),
          resendAfterSec: res.data.resendAfterSec,
          code: res.data.code,
          deliveryMethod: res.data.deliveryMethod || deliveryMethod,
        },
      });
      return { ok: true };
    })();

    requestInFlight = { phone, promise };
    try {
      return await promise;
    } finally {
      if (requestInFlight && requestInFlight.promise === promise) requestInFlight = null;
    }
  },

  async verifyOtp(codeOrFlow, handleArg, otpCodeArg) {
    // Two call shapes: `verifyOtp(code)` uses the active challenge's handle;
    // `verifyOtp(flow, handle, code)` pins the caller's flow + handle explicitly.
    const code = otpCodeArg ?? codeOrFlow;
    const requestedHandle = otpCodeArg !== undefined ? handleArg : undefined;
    const pinnedFlow: AuthFlowId | undefined =
      otpCodeArg !== undefined ? (codeOrFlow as AuthFlowId) : undefined;
    // A second submit (auto-complete plus the Verify button, or a double tap)
    // must not confirm the same code twice.
    const { challenge } = get();
    if (!challenge) {
      return { ok: false, error: "Please request an OTP first." };
    }
    const activeHandle = challenge.handle ?? challenge.otpToken;
    if (requestedHandle !== undefined && requestedHandle !== activeHandle) {
      return { ok: false, error: authCopy("CHALLENGE_MISMATCH") };
    }

    const epoch = challengeEpoch;
    const intentEpoch = challenge.intentEpoch ?? authAttempts.getIntentEpoch();
    // Only the current epoch blocks a new attempt; an orphaned verify from an
    // abandoned challenge is released in changePhone/logout below. A second
    // submit for the SAME challenge shares the in-flight verify instead of
    // reporting a failure: WebOTP autofill, a paste and a button tap can all
    // fire in one tick, and the caller that raced must still see success
    // (one repository call, one code confirmation).
    if (verifyInFlight && verifyInFlight.epoch === epoch) {
      return verifyInFlight.promise;
    }
    const promise = (async () => {
      set({ status: "verifying", error: null });
      let res: VerifyOtpResult;
      try {
        res = await repo().verifyOtp(activeHandle, code, pinnedFlow);
      } catch (err) {
        res = fail("AUTH_OTP_VERIFY_FAILED", messageOf(err, "Verification failed."));
      }

      if (!res || !res.success) {
        const message = res?.error?.message ?? "Verification failed.";
        if (epoch === challengeEpoch) set({ status: "otp_sent", error: message });
        return { ok: false, error: message };
      }

      // Epoch fence: changePhone / logout / a new request happened while this
      // code was in flight. confirm() already minted a Firebase session, so
      // discard exactly that one before returning.
      if (epoch !== challengeEpoch || !authAttempts.isIntentEpochCurrent(intentEpoch)) {
        await discardFencedSession(res.data.sessionRef);
        return { ok: false, error: "Verification was cancelled." };
      }

      try {
        await persistSession(res.data.user, res.data.accessToken, res.data.refreshToken);
      } catch (err) {
        // A device that cannot store the session must not present as signed in
        // AND must not leave a live Firebase session that no store owns.
        const message = "We could not save your session on this device. Please try again.";
        logger.warn("auth.session_persist_failed", { message: messageOf(err, message) });
        // Epoch moved during the write: a newer attempt owns state/storage now.
        // Release only this attempt's tokens — an unconditional clear queued
        // behind the newer persist would delete the new login, and setting
        // otp_sent would clobber its authenticated status.
        if (epoch !== challengeEpoch || !authAttempts.isIntentEpochCurrent(intentEpoch)) {
          await releasePersistedTokensIfOwned(res.data.accessToken);
          await discardFencedSession(res.data.sessionRef);
          return { ok: false, error: "Verification was cancelled." };
        }
        await clearPersistedSession().catch(() => undefined);
        await discardFencedSession(res.data.sessionRef);
        set({ status: "otp_sent", error: message });
        return { ok: false, error: message };
      }

      // logout / changePhone / a newer attempt can land during the storage
      // await. Re-check intentEpoch before adopting, and release only the
      // tokens this attempt wrote.
      if (epoch !== challengeEpoch || !authAttempts.isIntentEpochCurrent(intentEpoch)) {
        await releasePersistedTokensIfOwned(res.data.accessToken);
        await discardFencedSession(res.data.sessionRef);
        return { ok: false, error: "Verification was cancelled." };
      }

      // Identity changed underneath us (a newer verify or a logout): do not
      // overwrite the newer owner's state.
      if (get().user !== null && get().user?.id !== res.data.user.id) {
        await releasePersistedTokensIfOwned(res.data.accessToken);
        // confirm() minted a Firebase session for the other identity; it must
        // not stay signed in at the SDK layer while the UI keeps this user.
        await discardFencedSession(res.data.sessionRef);
        return { ok: false, error: "Verification was cancelled." };
      }

      identityEpoch += 1;
      useProfileStore.getState().hydrateFromAuth(res.data.user);
      profileRepository.refresh().catch((e: unknown) =>
        logger.warn("auth.profile_refresh_failed", {
          message: e instanceof Error ? e.message : String(e),
        }),
      );
      linkDeviceTokenInBackground(res.data.user.id);
      set({
        status: "authenticated",
        user: res.data.user,
        accessToken: res.data.accessToken,
        refreshToken: res.data.refreshToken,
        challenge: null,
        error: null,
      });
      return { ok: true };
    })();

    const owned = { epoch, promise };
    verifyInFlight = owned;
    try {
      return await promise;
    } finally {
      if (verifyInFlight === owned) verifyInFlight = null;
    }
  },

  adoptChallenge(toFlow, handle) {
    const { challenge } = get();
    if (!challenge) return { ok: false, code: "NO_CHALLENGE" };
    const activeHandle = challenge.handle ?? challenge.otpToken;
    if (activeHandle !== handle) return { ok: false, code: "CHALLENGE_MISMATCH" };
    if (
      challenge.intentEpoch !== undefined &&
      !authAttempts.isIntentEpochCurrent(challenge.intentEpoch)
    ) {
      return { ok: false, code: "STALE_EPOCH" };
    }
    const adopted = authService.adoptChallenge(toFlow, handle);
    if (!adopted.ok) return adopted;
    if (challenge.flow !== toFlow) set({ challenge: { ...challenge, flow: toFlow } });
    return { ok: true };
  },

  async resendOtp(flow) {
    const { challenge } = get();
    if (!challenge) return { ok: false, error: "No active OTP request." };
    // Store-enforced cooldown (the screen countdown is bypassable via direct
    // store calls, second tabs, or remounts — each bypass burns a real SMS).
    const elapsedSec = (Date.now() - challenge.requestedAt) / 1000;
    const remainingSec = Math.ceil(challenge.resendAfterSec - elapsedSec);
    if (remainingSec > 0) {
      return { ok: false, error: `Please wait ${remainingSec}s before requesting a new code.` };
    }
    return get().requestOtp(
      challenge.phone,
      challenge.deliveryMethod || DEFAULT_DELIVERY_METHOD,
      undefined,
      flow ?? challenge.flow,
    );
  },

  changePhone() {
    // Abandon the challenge on both sides; an in-flight verify is fenced out.
    // The send owner is released so the next request is not blocked by an
    // abandoned one that is still waiting on the network.
    nextChallengeEpoch();
    authAttempts.invalidateAuthAttempts("changePhone");
    requestInFlight = null;
    verifyInFlight = null;
    repo().cancelChallenge();
    set({
      status: "unauthenticated",
      challenge: null,
      error: null,
    });
  },

  async logout(options) {
    // Fence first: a verify resolving after this call must not restore a session.
    // intentEpoch bumps synchronously BEFORE the awaited device-token unlink.
    nextChallengeEpoch();
    authAttempts.invalidateAuthAttempts("logout");
    identityEpoch += 1;
    requestInFlight = null;
    verifyInFlight = null;
    repo().cancelChallenge?.();
    const { refreshToken, user: currentUser } = get();
    const uid = currentUser?.id;
    // Marker-first erasure: record the pending purge synchronously, before
    // any await below, so dying mid-logout still retries it at next boot.
    if (options?.purgeLocalCaches && uid) writePendingPurge(uid);
    // CUS-05: await the unlink BEFORE sign-out so the unregister call still
    // holds a valid auth token (fire-and-forget raced the sign-out and lost
    // it). Bounded by DEVICE_UNLINK_TIMEOUT_MS so a dead network cannot trap
    // the user signed in; a failed/timed-out unlink never blocks sign-out.
    // A guest has no device token to unlink — calling the service with
    // `undefined` used to hit the endpoint for a session that does not exist.
    if (uid) await unlinkDeviceTokenBeforeSignOut(uid);
    await repo().logout(refreshToken);
    await clearPersistedSession();
    profileRepository.clearCache();
    // DPDP erasure: a deleted account's uid never comes back, so its scoped
    // localStorage rows (addresses, notification bodies, cart, notes, loyalty)
    // must not linger on the device. Ordinary logout keeps them for the
    // returning customer.
    if (options?.purgeLocalCaches && uid) {
      const removed = purgeScopedLocalCaches(uid);
      if (removed.length > 0) logger.info("auth.purged_scoped_caches", { count: removed.length });
    }
    set({
      status: "guest",
      user: null,
      accessToken: null,
      refreshToken: null,
      challenge: null,
      error: null,
    });
    // Shared-device hygiene: drop the previous account's IndexedDB document
    // cache before the next person signs in (no-op in memory-cache/test envs).
    await clearPersistentFirestoreCacheAfterIdentityExit();
  },

  clearError() {
    set({ error: null });
  },

  async expireSession(reason) {
    const current = get();
    // Only a live signed-in session can expire. A repeat call (Firebase emits
    // more than one null) or a call after logout is a no-op.
    if (current.status !== "authenticated" || !current.user) return false;
    // A newer login than the one Firebase reported gone: never clobber it.
    if (reason?.uid && current.user.id !== reason.uid) return false;

    // Same fencing as logout: an in-flight verify/refresh must not restore the
    // session we are about to drop.
    nextChallengeEpoch();
    authAttempts.invalidateAuthAttempts("userReset");
    identityEpoch += 1;
    requestInFlight = null;
    verifyInFlight = null;
    repo().cancelChallenge?.();
    await clearPersistedSession();
    profileRepository.clearCache();
    set({
      status: "session_expired",
      user: null,
      accessToken: null,
      refreshToken: null,
      challenge: null,
      // Authored copy (allow-listed in userMessages): the login screen
      // displays it instead of a silent form after a forced expiry.
      error: SESSION_EXPIRED_ERROR,
    });
    await clearPersistentFirestoreCacheAfterIdentityExit({ expiredNotice: true });
    return true;
  },
}));

// Selector helpers to avoid re-renders. Single definition of
// "authenticated" for the whole app (mirrors useRequireAuth's identity
// check): status + token + user identity (id + phone). A token-only
// session (corrupt/partial restore) is NOT authenticated anywhere —
// payment, checkout, and repository gates all share this.
export const selectIsAuthenticated = (s: AuthState) =>
  s.status === "authenticated" && !!s.accessToken && !!s.user?.id && !!s.user?.phone;

export const selectIsGuest = (s: AuthState) => s.status !== "authenticated";

// Loop 36/120 (finding 6): publish the uid source to the shared scoping
// helper (which deliberately does NOT import this module — see its header
// for the import-cycle rationale). Every user-owned persisted store
// (orders / notifications / checkout / loyalty) keys its storage by the
// uid reported here and re-scopes on change.
configureAuthUidSource({
  getUid: () => useAuthStore.getState().user?.id ?? null,
  subscribe: (listener) => useAuthStore.subscribe(listener as (s: AuthState) => void),
});

// Record the last AUTHENTICATED uid durably. Without this writer the guest-boot
// recovery could never detect an unobserved identity exit and would silently
// leave the previous account's Firestore IndexedDB cache on the device.
// A null uid does NOT clear it: only a completed observed exit (or a successful
// recovery clear) does, so a guest boot can act on the marker.
onAuthUidChange((uid) => {
  if (uid) writeLastAuthUid(uid);
});

if (typeof window !== "undefined" && import.meta.env.DEV) {
  (window as any).useAuthStore = useAuthStore;
}
