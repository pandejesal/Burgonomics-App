/**
 * ProfileRepository — the single entry point UI uses to read or
 * mutate the current user's profile. Delegates persistence to
 * `useProfileStore` and validation/latency to `profileService`.
 *
 * Real channels (no `/v1` REST layer exists):
 *   - `refresh()`    → Firestore `users/{uid}` (profileService.me)
 *   - `update()`     → Firestore `users/{uid}` merge (profileService.update)
 *   - `requestPhoneChange()` → POST `/auth/phoneChange/request` (fail-closed 503 until SMS OTP vendor is configured)
 *   - `confirmPhoneChange()` → POST `/auth/phoneChange/confirm` (syncs Firebase-verified phone, idempotent, audited)
 *   - `requestAccountDeletion()` → POST `/auth/deleteAccount` on the Functions base
 */
import type { ApiResult } from "@/core/network/http";
import { fail, ok } from "@/core/network/http";
import { useProfileStore } from "@/features/profile/state/profileStore";
import type { ProfileInput, UserProfile } from "@/features/profile/models";

const loadProfileService = () =>
  import("@/features/profile/services/profileService").then((m) => m.profileService);

export class ProfileRepository {
  readonly name = "ProfileRepository";

  get(): UserProfile | null {
    return useProfileStore.getState().profile;
  }

  hydrateFromAuth(user: { id: string; phone: string; name?: string } | null) {
    useProfileStore.getState().hydrateFromAuth(user);
  }

  async refresh(): Promise<ApiResult<UserProfile | null>> {
    useProfileStore.getState().setStatus("refreshing");
    const profileService = await loadProfileService();
    const res = await profileService.me();
    // Identity fence: this read is fire-and-forget from auth bootstrap, so it
    // can resolve after a logout+login. Applying A's profile over B's store
    // (or onto a signed-out store) would leak A's details; only the account
    // that is CURRENTLY hydrated may accept the patch.
    const current = useProfileStore.getState().profile;
    if (res.success && res.data && current && res.data.id === current.id) {
      useProfileStore.getState().applyPatch(res.data);
    }
    useProfileStore.getState().setStatus("idle");
    return res;
  }

  async update(patch: ProfileInput): Promise<ApiResult<UserProfile>> {
    // Identity fence (mirrors refresh()): capture the account this write
    // belongs to BEFORE awaiting, so a logout+login during the write can
    // never have A's patch applied to B's profile.
    const profileIdAtStart = useProfileStore.getState().profile?.id ?? null;
    if (!profileIdAtStart) {
      return fail("NO_PROFILE", "No profile is loaded for the current account.");
    }
    useProfileStore.getState().setUpdating(true);
    const profileService = await loadProfileService();
    const res = await profileService.update(patch);
    if (!res.success) {
      useProfileStore.getState().setUpdating(false);
      useProfileStore.getState().setError(res.error.message);
      return res;
    }
    const current = useProfileStore.getState().profile;
    if (!current || current.id !== profileIdAtStart) {
      useProfileStore.getState().setUpdating(false);
      return fail(
        "NO_PROFILE",
        "The signed-in account changed while the profile update was in progress.",
      );
    }
    useProfileStore.getState().applyPatch(res.data);
    useProfileStore.getState().setUpdating(false);
    const next = useProfileStore.getState().profile;
    if (!next) {
      return fail("NO_PROFILE", "No profile is loaded for the current account.");
    }
    return ok(next);
  }

  async requestPhoneChange(phone: string) {
    const profileService = await loadProfileService();
    return profileService.requestPhoneChange(phone);
  }

  async confirmPhoneChange(newPhone: string, idempotencyKey?: string) {
    const profileService = await loadProfileService();
    return profileService.confirmPhoneChange(newPhone, idempotencyKey);
  }

  async requestAccountDeletion() {
    const profileService = await loadProfileService();
    return profileService.requestDeleteAccount();
  }

  clearCache() {
    useProfileStore.getState().clear();
  }
}

export const profileRepository = new ProfileRepository();
