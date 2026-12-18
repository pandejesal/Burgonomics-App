/**
 * DPDP consent sync.
 *
 * The local flag/toggle is still written first so the UI is instant. This
 * service then mirrors the decision to the server, where it becomes durable
 * evidence (`users/{uid}/consent_events`). If the customer is signed out, the
 * local choice is kept and no server call is made; the next authenticated
 * change records the account-scoped state.
 *
 * W8-R1-F1: "no server call happened" and "the server confirmed it" are
 * different outcomes. Both used to return `ok(undefined)`, so the consent
 * banner cleared its pending-sync flag after a signed-out accept and the
 * device consent never reached the account. The success payload now says
 * whether the record was actually synced (`{ synced: boolean }`).
 *
 * W9-R1-F1: this module only reports the outcome. Deciding what to do with a
 * `synced: false` / failure — queue the purpose and retry on the next
 * authenticated session — lives in `consentPending.ts`, which every write path
 * (banner and Settings toggles) goes through.
 */
import { fail, ok, type ApiResult } from "@/core/network/http";
import { fetchWithTimeout } from "@/core/network/fetchWithTimeout";
import { functionsApiRoot } from "@/core/config/functionsBase";
import { CONSENT_NOTICE_VERSION } from "@/features/settings/services/consentNotice";

export type ConsentPurpose =
  "essential" | "analytics" | "personalized_ads" | "whatsapp_updates" | "marketing";

// Re-exported so callers/tests that already import the consent wire module do
// not need a second import path.
export { CONSENT_NOTICE_VERSION };

/**
 * Success payload for a consent write.
 *
 * `synced: false` means only the device copy exists (signed out, or a 404 build
 * that does not serve `/consent/record`). Callers must keep their pending-sync
 * flag so the next authenticated session retries — the local choice is real,
 * the account-scoped evidence is not yet written.
 */
export interface ConsentSyncOutcome {
  synced: boolean;
}

interface ConsentResponse {
  consent?: {
    purpose?: string;
    granted?: boolean;
    noticeVersion?: string;
    updatedAt?: string;
  };
}

export async function recordConsent(
  purpose: ConsentPurpose,
  granted: boolean,
  method: string,
  noticeVersion: string | null = CONSENT_NOTICE_VERSION,
  /**
   * The account the caller's queue entry belongs to (null = unclaimed guest
   * choice). The POST is authenticated by `auth.currentUser`, which a
   * cross-tab account switch can change between queueing and sending: without
   * this check the new account received the old account's consent and the old
   * entry was cleared as "synced".
   */
  expectedUid?: string | null,
): Promise<ApiResult<ConsentSyncOutcome>> {
  try {
    const { auth, getAppCheckToken } = await import("@/core/config/firebase");
    const user = auth.currentUser;
    if (!user) return ok({ synced: false });
    // A tagged entry may only be posted by that same account. A guest entry
    // (null) is claimable by whichever account is signed in.
    if (typeof expectedUid === "string" && user.uid !== expectedUid) {
      return ok({ synced: false });
    }
    const postingUid = user.uid;

    const token = await user.getIdToken();
    const { appConfig } = await import("@/core/config/env");
    const apiBase = functionsApiRoot(appConfig.integrations.paymentsApiBaseUrl);
    const appCheckToken = await getAppCheckToken();

    const res = await fetchWithTimeout(`${apiBase}/consent/record`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${token}`,
        ...(appCheckToken ? { "X-Firebase-AppCheck": appCheckToken } : {}),
      },
      // The version is evidence of WHICH notice was accepted; the server
      // validates it against its append-only allowlist and stamps its own
      // current version when the field is absent.
      body: JSON.stringify({
        purpose,
        granted,
        method,
        ...(noticeVersion ? { noticeVersion } : {}),
      }),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      let body: { code?: string; error?: string } | null = null;
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
      // 404 is "this build's Functions app does not serve the route": keep the
      // local choice instead of making the settings toggle look broken. The
      // caller (`consentPending.recordConsentDurably`) keeps the queue entry,
      // so the next authenticated session records it.
      //
      // W6-R5-F1: a 503 is NOT proof the route is absent — the live
      // PETPOOJA_ONLY profile answers 503 while the Functions app is deployed,
      // and treating that as success silently dropped consent evidence while
      // the UI reported success. Return a retryable failure so callers keep
      // their local flag/restore the toggle and the customer can retry.
      if (res.status === 404) return ok({ synced: false });
      if (res.status === 401) {
        return fail("UNAUTHORIZED", "Sign in again to save your privacy choice.", false);
      }
      return fail(
        body?.code ?? "CONSENT_SYNC_FAILED",
        body?.error ?? "Couldn't save that privacy choice. Please try again.",
        true,
      );
    }

    const body = (await res.json().catch(() => null)) as ConsentResponse | null;
    if (!body?.consent || body.consent.granted !== granted) {
      return fail(
        "INVALID_CONSENT_RESPONSE",
        "The server didn't confirm that choice. Please try again.",
        true,
      );
    }
    // The session changed while the POST was in flight: do NOT report synced,
    // so the caller keeps its entry instead of clearing one it cannot prove
    // belongs to the account that answered.
    if (auth.currentUser?.uid !== postingUid) return ok({ synced: false });
    return ok({ synced: true });
  } catch {
    return fail(
      "CONSENT_SYNC_FAILED",
      "Couldn't save that privacy choice. Please try again.",
      true,
    );
  }
}
