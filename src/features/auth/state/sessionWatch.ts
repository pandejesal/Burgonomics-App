/**
 * C10 (session 20261129, customer-logic + cross-cutting verification): one
 * app-lifetime Firebase Auth listener, so a dead session is visible without a
 * reload.
 *
 * There was no `onAuthStateChanged`/`onIdTokenChanged` subscriber anywhere in
 * the app (the one hit was a one-shot wait inside `profileService.me()`), so a
 * revoked refresh token or a disabled account changed nothing in the UI: the
 * store stayed `authenticated`, protected routes kept rendering the previous
 * customer's data, and requests failed with generic network wording. Firebase
 * reports exactly this case as `onIdTokenChanged(null)` - including the
 * `auth/user-disabled` and `auth/user-token-expired` outcomes of a forced
 * refresh.
 *
 * The listener only EXPIRES a session that the store already believes in; it
 * never signs anyone in and never talks to the server (`expireSession()` is
 * local-only, because the session is already dead). Two guards keep it honest:
 *
 *  - A null is ignored unless the store is `authenticated` - so the initial
 *    null Firebase emits while restoring persistence cannot flush a boot.
 *  - The store must still hold the uid this listener last saw live, so a null
 *    queued before a newer login cannot clobber that login.
 */
import { auth } from "@/core/config/firebase";
import { logger } from "@/core/logging/logger";
import { useAuthStore } from "./authStore";

let installed = false;
let lastLiveUid: string | null = null;

export function watchAuthSession(): void {
  if (installed) return;
  installed = true;

  try {
    auth.onIdTokenChanged((user) => {
      if (user) {
        const previousLiveUid = lastLiveUid;
        lastLiveUid = user.uid;
        // Another tab signed in as a DIFFERENT account. Firebase Auth
        // persistence is shared, so this tab's store is now stale: its reads and
        // writes are already refused by the identity fence, but it must also
        // stop DISPLAYING the previous account. Expire locally (never
        // `auth.signOut()`, which would end the live device session) so the
        // screen converges to the live identity instead of showing A's data.
        const current = useAuthStore.getState();
        if (
          previousLiveUid !== null &&
          previousLiveUid !== user.uid &&
          current.status === "authenticated" &&
          current.user &&
          current.user.id === previousLiveUid
        ) {
          void current
            .expireSession({ uid: current.user.id })
            .then((expired) => {
              if (expired) logger.warn("auth.session_superseded_in_other_tab", {});
            })
            .catch((err: unknown) => {
              logger.warn("auth.session_supersede_failed", {
                message: err instanceof Error ? err.message : String(err),
              });
            });
        }
        return;
      }
      const current = useAuthStore.getState();
      if (current.status !== "authenticated" || !current.user) return;
      if (lastLiveUid && current.user.id !== lastLiveUid) return;
      lastLiveUid = null;
      void current
        .expireSession({ uid: current.user.id })
        .then((expired) => {
          if (expired) logger.warn("auth.session_expired_by_firebase", {});
        })
        .catch((err: unknown) => {
          logger.warn("auth.session_expiry_failed", {
            message: err instanceof Error ? err.message : String(err),
          });
        });
    });
  } catch (err: unknown) {
    // A dead auth instance must not take the app down with it; the HTTP layer
    // still refuses every request on its own.
    installed = false;
    logger.warn("auth.session_watch_unavailable", {
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

/** Test seam: forget the installation so a fresh listener can be captured. */
export function __resetSessionWatchForTests(): void {
  installed = false;
  lastLiveUid = null;
}
