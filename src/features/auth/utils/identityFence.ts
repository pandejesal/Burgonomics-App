import { currentScopedUid } from "@/features/auth/utils/scopedPersistence";

/**
 * The single identity fence for user-owned PII and money operations.
 *
 * Firebase Auth persists in IndexedDB and is SHARED across tabs: another tab
 * signing in as B changes `auth.currentUser` in THIS tab immediately, while the
 * app store (`useAuthStore`, the uid every local scope and every UI surface keys
 * on) only updates when this tab observes the switch. Compare only the store and
 * an address read/write, a profile edit - even `DELETE ACCOUNT` - can target the
 * OTHER account: B's addresses get persisted under A's key, A's edit lands on
 * B's `users/{uid}` document, and the deletion call removes B's account while A
 * keeps looking at their own screen.
 *
 * A service that reads or writes user-owned data must therefore compare BOTH
 * identities and refuse on any disagreement. Fails closed on a missing store uid
 * (nothing is scoped yet, so the caller's own auth check governs).
 */
export function identityMismatch(sdkUid: string | null | undefined): boolean {
  const scoped = currentScopedUid();
  if (!scoped || !sdkUid) return false;
  return scoped !== sdkUid;
}

export const IDENTITY_CHANGED_MESSAGE =
  "Your session changed in another window - please reload and try again.";
