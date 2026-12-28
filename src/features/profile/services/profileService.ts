/**
 * ProfileService — the customer profile channel.
 *
 *   read    → Firestore `users/{uid}` (me)
 *   write   → Firestore `users/{uid}` merge (update)
 *   phone   → POST {functionsApiRoot}/auth/phoneChange/{request,confirm}
 *   erase   → POST {functionsApiRoot}/auth/deleteAccount (requestDeleteAccount)
 *
 * There is no `/v1/profile` REST route; the old header described a backend
 * that was never built. Validation and the synthetic-email sanitizer live here;
 * the store holds UI state.
 */
import { fail, ok, type ApiResult } from "@/core/network/http";
import { IDENTITY_CHANGED_MESSAGE, identityMismatch } from "@/features/auth/utils/identityFence";
import { fetchWithTimeout } from "@/core/network/fetchWithTimeout";
import { FunctionsBaseNotConfiguredError, functionsApiRoot } from "@/core/config/functionsBase";
import { logger } from "@/core/logging/logger";
import type { ProfileInput, UserProfile } from "@/features/profile/models";
import { isSyntheticEmail } from "@/features/profile/state/profileStore";

/**
 * P1-4 read-boundary filter: legacy Firestore docs may carry the fabricated
 * `<phone>@burgonomics.in` address. Anything read back through me()/refresh()
 * is sanitized here so the synthetic value can never reach the UI or the
 * store (null = the documented "erase" semantics).
 */
export function sanitizeProfileDoc<T extends { email?: string | null } | null | undefined>(
  profile: T,
): T {
  if (profile && isSyntheticEmail(profile.email)) {
    return { ...profile, email: null };
  }
  return profile;
}

function validate(patch: ProfileInput): string | null {
  if (patch.fullName !== undefined && !patch.fullName.trim()) return "Full name is required.";
  // Email tri-state: string = set, null = erase (skip format check),
  // undefined = untouched. "" is never valid — callers must send
  // undefined instead, so an empty string can never reach Firestore.
  if (
    patch.email !== null &&
    patch.email !== undefined &&
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(patch.email)
  )
    return "Enter a valid email address.";
  if (patch.dateOfBirth) {
    const d = new Date(patch.dateOfBirth);
    if (Number.isNaN(d.getTime())) return "Enter a valid date of birth.";
    if (d.getTime() > Date.now()) return "Date of birth cannot be in the future.";
  }
  return null;
}

const ALLOWED_PHONE_CHARS_RE = /^[\d+\s()-]+$/;

function normalizeCustomerPhoneInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || !ALLOWED_PHONE_CHARS_RE.test(trimmed)) return null;
  const compact = trimmed.replace(/[\s()-]/g, "");
  if (compact.includes("+")) {
    if (!compact.startsWith("+91") || compact.lastIndexOf("+") !== 0) {
      return null;
    }
  }
  let digits = compact.replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  return digits.length === 10 ? `+91${digits}` : null;
}

export interface PhoneChangeConfirmResult {
  phone: string;
  changed: boolean;
  idempotentReplay: boolean;
  requestId?: string;
  auditLogId?: string | null;
}

function parseJsonBody(text: string): { code?: string; error?: string } | null {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object"
      ? (parsed as { code?: string; error?: string })
      : null;
  } catch {
    return null;
  }
}

function mapPhoneChangeError(status: number, body: { code?: string } | null): ApiResult<never> {
  switch (body?.code) {
    case "REAUTH_REQUIRED":
      return fail(
        "REAUTH_REQUIRED",
        "For your security, sign in again before changing your phone number.",
        false,
      );
    case "PHONE_UNCHANGED":
      return fail("PHONE_UNCHANGED", "That phone number is already linked to your account.", false);
    case "PHONE_CHANGE_PROVIDER_UNCONFIGURED":
      return fail(
        "PHONE_CHANGE_PROVIDER_UNCONFIGURED",
        "Changing your phone number requires SMS verification, which isn't enabled yet. Please contact support.",
        false,
      );
    case "PHONE_NOT_VERIFIED":
      return fail(
        "PHONE_NOT_VERIFIED",
        "Verify the new phone number with OTP before updating your profile.",
        false,
      );
    case "INVALID_PHONE":
      return fail("INVALID_PHONE", "Enter a valid 10-digit Indian mobile number.", false);
    case "IDEMPOTENCY_CONFLICT":
      return fail(
        "IDEMPOTENCY_CONFLICT",
        "This phone-change request conflicted with an earlier attempt. Please try again.",
        false,
      );
    case "ACCOUNT_DELETED":
    case "ACCOUNT_DISABLED":
    case "ACCOUNT_NOT_FOUND":
      return fail(body.code, "This account cannot update its phone number right now.", false);
    case "RATE_LIMITED":
      return fail(
        "RATE_LIMITED",
        "Too many phone change attempts. Please wait a bit and try again.",
        true,
      );
    default:
      if (status === 429) {
        return fail(
          "RATE_LIMITED",
          "Too many phone change attempts. Please wait a bit and try again.",
          true,
        );
      }
      if (status === 503) {
        return fail(
          "PHONE_CHANGE_PROVIDER_UNCONFIGURED",
          "Phone verification is currently unavailable. Please try again later.",
          false,
        );
      }
      return fail("SERVER_ERROR", "We couldn't update your phone number. Please try again.");
  }
}

export const profileService = {
  async update(patch: ProfileInput): Promise<ApiResult<ProfileInput>> {
    const err = validate(patch);
    if (err) return fail("INVALID_PROFILE", err);

    try {
      const { db, auth } = await import("@/core/config/firebase");
      const { doc, setDoc } = await import("firebase/firestore");
      const user = auth.currentUser;
      if (!user) return fail("UNAUTHORIZED", "Not logged in");
      if (identityMismatch(user.uid)) return fail("AUTH_CHANGED", IDENTITY_CHANGED_MESSAGE);

      const userRef = doc(db, "users", user.uid);

      // Firestore rejects undefined values, so we filter them out — but
      // null is KEPT deliberately: `email: null` must reach the document
      // to erase the stored address (undefined = don't touch, null = erase).
      const cleanPatch = Object.fromEntries(
        Object.entries(patch).filter(([_, v]) => v !== undefined),
      );

      await setDoc(
        userRef,
        {
          ...cleanPatch,
          updatedAt: new Date().toISOString(),
        },
        { merge: true },
      );
      return ok(patch);
    } catch (error: any) {
      // Raw Firestore text is telemetry only: it can carry document paths and
      // internals. The customer gets a fixed, honest message.
      console.error("Firestore profile update error:", error);
      return fail("SERVER_ERROR", "We couldn't save your profile. Please try again.");
    }
  },

  async requestPhoneChange(phone: string): Promise<ApiResult<{ challengeId: string }>> {
    const normalizedPhone = normalizeCustomerPhoneInput(phone);
    if (!normalizedPhone) {
      return fail("INVALID_PHONE", "Enter a valid 10-digit Indian mobile number.", false);
    }

    try {
      const { auth } = await import("@/core/config/firebase");
      const { appConfig } = await import("@/core/config/env");
      const user = auth.currentUser;
      if (!user) return fail("UNAUTHORIZED", "Not logged in", false);
      if (identityMismatch(user.uid)) return fail("AUTH_CHANGED", IDENTITY_CHANGED_MESSAGE, false);

      // Fail closed BEFORE App Check if this build has no Functions base URL.
      const apiBase = functionsApiRoot(appConfig.integrations.paymentsApiBaseUrl);
      const token = await user.getIdToken(true);
      const { getAppCheckToken } = await import("@/core/config/firebase");
      const appCheckToken = await getAppCheckToken();

      const res = await fetchWithTimeout(`${apiBase}/auth/phoneChange/request`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Authorization: `Bearer ${token}`,
          ...(appCheckToken ? { "X-Firebase-AppCheck": appCheckToken } : {}),
        },
        body: JSON.stringify({ newPhone: normalizedPhone }),
      });

      const text = await res.text().catch(() => "");
      const body = parseJsonBody(text);
      if (!res.ok) {
        return mapPhoneChangeError(res.status, body);
      }
      const challengeId = (body as { challengeId?: unknown } | null)?.challengeId;
      if (typeof challengeId !== "string" || !challengeId.trim()) {
        return fail(
          "SERVER_ERROR",
          "Phone verification could not be started. Please try again.",
          false,
        );
      }
      return ok({ challengeId: challengeId.trim() });
    } catch (err: unknown) {
      if (err instanceof FunctionsBaseNotConfiguredError) {
        logger.warn("profile.phone_change_base_unconfigured");
        return fail(
          "PROFILE_NOT_CONFIGURED",
          "Phone changes aren't available on this build. Please contact support.",
          false,
        );
      }
      logger.warn("profile.phone_change_request_failed");
      return fail("SERVER_ERROR", "We couldn't reach the phone verification service.");
    }
  },

  async confirmPhoneChange(
    newPhone: string,
    idempotencyKey?: string,
  ): Promise<ApiResult<PhoneChangeConfirmResult>> {
    const normalizedPhone = normalizeCustomerPhoneInput(newPhone);
    if (!normalizedPhone) {
      return fail("INVALID_PHONE", "Enter a valid 10-digit Indian mobile number.", false);
    }

    try {
      const { auth } = await import("@/core/config/firebase");
      const { appConfig } = await import("@/core/config/env");
      const user = auth.currentUser;
      if (!user) return fail("UNAUTHORIZED", "Not logged in", false);
      if (identityMismatch(user.uid)) return fail("AUTH_CHANGED", IDENTITY_CHANGED_MESSAGE, false);

      // Fail closed BEFORE App Check if this build has no Functions base URL.
      const apiBase = functionsApiRoot(appConfig.integrations.paymentsApiBaseUrl);
      const token = await user.getIdToken(true);
      const { getAppCheckToken } = await import("@/core/config/firebase");
      const appCheckToken = await getAppCheckToken();

      const res = await fetchWithTimeout(`${apiBase}/auth/phoneChange/confirm`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Authorization: `Bearer ${token}`,
          ...(appCheckToken ? { "X-Firebase-AppCheck": appCheckToken } : {}),
        },
        body: JSON.stringify({
          newPhone: normalizedPhone,
          ...(idempotencyKey ? { idempotencyKey } : {}),
        }),
      });

      const text = await res.text().catch(() => "");
      const body = parseJsonBody(text);
      if (!res.ok) {
        return mapPhoneChangeError(res.status, body);
      }

      const data = body as {
        success?: unknown;
        phone?: unknown;
        changed?: unknown;
        idempotentReplay?: unknown;
        requestId?: unknown;
        auditLogId?: unknown;
      } | null;
      if (data?.success !== true || data.phone !== normalizedPhone) {
        return fail("SERVER_ERROR", "Phone update could not be confirmed by the server.", false);
      }

      return ok({
        phone: normalizedPhone,
        changed: data.changed === true,
        idempotentReplay: data.idempotentReplay === true,
        ...(typeof data.requestId === "string" ? { requestId: data.requestId } : {}),
        auditLogId: typeof data.auditLogId === "string" ? data.auditLogId : null,
      });
    } catch (err: unknown) {
      if (err instanceof FunctionsBaseNotConfiguredError) {
        logger.warn("profile.phone_change_base_unconfigured");
        return fail(
          "PROFILE_NOT_CONFIGURED",
          "Phone changes aren't available on this build. Please contact support.",
          false,
        );
      }
      logger.warn("profile.phone_change_confirm_failed");
      return fail("SERVER_ERROR", "We couldn't update your phone number. Please try again.");
    }
  },

  // Loop 50/120: real DPDP erasure via POST /auth/deleteAccount (deletes
  // the caller's own Auth user; the deletion trigger scrubs carts/admins/
  // PII). The old Netlify path never existed — deletion always failed.
  async requestDeleteAccount(): Promise<ApiResult<{ ticketId: string }>> {
    try {
      const { auth } = await import("@/core/config/firebase");
      const { appConfig } = await import("@/core/config/env");
      const user = auth.currentUser;
      if (!user) return fail("UNAUTHORIZED", "Not logged in");
      if (identityMismatch(user.uid)) return fail("AUTH_CHANGED", IDENTITY_CHANGED_MESSAGE);

      const token = await user.getIdToken(true);
      // Same API root as every other server-owned route. This used to fall back
      // to the owner's production project when no env var was set, so a local
      // build could delete a real account. `functionsApiRoot` fails closed and
      // must run BEFORE App Check (a build without a base must fail with the
      // typed config error, not an attestation error).
      const apiBase = functionsApiRoot(appConfig.integrations.paymentsApiBaseUrl);
      const { getAppCheckToken } = await import("@/core/config/firebase");
      const appCheckToken = await getAppCheckToken();
      const res = await fetchWithTimeout(`${apiBase}/auth/deleteAccount`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Authorization: `Bearer ${token}`,
          // The route is App Check-enrolled; without this header enforcement
          // would 403 every DPDP deletion.
          ...(appCheckToken ? { "X-Firebase-AppCheck": appCheckToken } : {}),
        },
        body: JSON.stringify({ confirm: true }),
      });

      if (!res.ok) {
        const text = await res.text().catch(() => "");
        let body: { code?: string; error?: string } | null = null;
        try {
          body = JSON.parse(text);
        } catch {
          body = null;
        }
        if (body?.code === "REAUTH_REQUIRED") {
          return fail(
            "REAUTH_REQUIRED",
            "For your security, sign in again before deleting your account.",
            false,
          );
        }
        return fail("SERVER_ERROR", `Deletion failed (HTTP ${res.status}): ${text}`);
      }

      const data = (await res.json()) as { success?: boolean; uid?: string };
      if (!data.success) {
        return fail("SERVER_ERROR", "Deletion was not completed by the server.");
      }

      const ticketId = `del_${Date.now().toString(36)}`;
      return ok({ ticketId });
    } catch (err: any) {
      if (err instanceof FunctionsBaseNotConfiguredError) {
        logger.warn("profile.delete_account_base_unconfigured");
        return fail(
          "PROFILE_NOT_CONFIGURED",
          "Account deletion isn't available on this build. Please contact support.",
          false,
        );
      }
      console.error("Account deletion request failed:", err);
      return fail("SERVER_ERROR", `Failed to reach deletion service: ${err?.message || err}`);
    }
  },

  async me(): Promise<ApiResult<UserProfile | null>> {
    try {
      const { db, auth } = await import("@/core/config/firebase");
      const { doc, getDoc } = await import("firebase/firestore");
      let user = auth.currentUser;

      if (!user) {
        user = await new Promise((resolve) => {
          const unsubscribe = auth.onAuthStateChanged((u) => {
            unsubscribe();
            resolve(u);
          });
          setTimeout(() => {
            unsubscribe();
            resolve(null);
          }, 3000);
        });
      }

      if (!user) {
        console.warn("profileService.me(): No active firebase session.");
        return ok(null);
      }

      const userRef = doc(db, "users", user.uid);
      const userSnap = await getDoc(userRef);
      if (userSnap.exists()) {
        const data = userSnap.data();
        return ok(sanitizeProfileDoc(data as UserProfile));
      }
      return ok(null);
    } catch (error) {
      console.error("Firestore profile fetch error:", error);
      const code = (error as { code?: unknown } | null)?.code;
      const denied = code === "permission-denied" || code === "unauthenticated";
      return fail(
        denied ? "PROFILE_ACCESS_DENIED" : "PROFILE_READ_FAILED",
        denied
          ? "We don't have permission to load your profile right now."
          : "Couldn't load your profile. Please try again.",
        !denied,
      );
    }
  },
};
