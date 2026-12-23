/**
 * ProfileService — the customer profile channel.
 *
 *   read  → Firestore `users/{uid}` (me)
 *   write → Firestore `users/{uid}` merge (update)
 *   erase → POST {functionsApiRoot}/auth/deleteAccount (requestDeleteAccount)
 *
 * There is no `/v1/profile` REST route; the old header described a backend
 * that was never built. Validation and the synthetic-email sanitizer live here;
 * the store holds UI state.
 */
import { delay, fail, ok, type ApiResult } from "@/core/network/http";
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

  async requestPhoneChange(_phone: string): Promise<ApiResult<{ challengeId: string }>> {
    await delay(150);
    // Placeholder — the future backend triggers an OTP challenge.
    return fail("NOT_IMPLEMENTED", "Phone changes require verification. Coming soon.");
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
      return ok(null);
    }
  },
};
