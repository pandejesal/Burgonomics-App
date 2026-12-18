/**
 * SettingsRepository — UI-facing surface for the app preferences screen.
 *
 * Theme/language/consent are install-global and stay in `settingsStore`, which
 * IS the persistence for them (versioned `burg.settings.ui.v1` payload with a
 * legacy read-only migration). There is no settings server endpoint in this
 * build, so `update()` performs the real local write and mirrors the two
 * optional-purpose toggles to the consent ledger — it never awaits a fake
 * PATCH (W7-R1-F5 removed one that only slept 80ms and echoed the patch back).
 * When the ledger cannot be written (signed out, 404 build, offline) the
 * choice is queued by `consentPending` and replayed on the next authenticated
 * session rather than being reported as recorded (W9-R1-F1).
 *
 * Notification preferences are per-account/device (contract C-01): they live
 * in `useNotificationPrefsStore` keyed by uid and sync through the real
 * preferences API, so this repository never reports a local write as a
 * server success.
 */
import { fail, ok, type ApiResult } from "@/core/network/http";
import { recordConsentDurably } from "@/features/settings/services/consentPending";
import type { ConsentPurpose } from "@/features/settings/services/consentService";
import { isValidSettingsPatch, useSettingsStore } from "@/features/settings/state/settingsStore";
import { useNotificationPrefsStore } from "@/features/settings/state/notificationPrefsStore";
import type { AppSettings, NotificationPreferences } from "@/features/settings/models";
import { currentScopedUid } from "@/features/auth/utils/scopedPersistence";
import { requestPushPermissions } from "@/shared/platform/pushNotifications";

function notificationFailureMessage(code: string): string {
  switch (code) {
    case "unauthenticated":
      return "Sign in again to save notification preferences.";
    case "forbidden":
      return "This account can't change notification preferences.";
    case "offline":
      return "Saved on this device. We'll sync when you're back online.";
    case "conflict":
      return "Another device changed these preferences. Review the conflict.";
    case "not_found":
      return "Notification settings aren't available on this app build. Your choices are stored on this device.";
    case "not_configured":
      // Same honest copy as `not_found`: this build has no backend configured,
      // so the customer's choices stay on the device instead of syncing.
      return "Notification settings aren't available on this app build. Your choices are stored on this device.";
    case "bad_request":
      return "We couldn't save these settings. Please update the app or try again.";
    case "invalid_response":
      return "The server returned an unexpected response. Your choices are stored on this device.";
    default:
      return "Couldn't save notification preferences yet. We'll retry.";
  }
}

export class SettingsRepository {
  readonly name = "SettingsRepository";

  get(): AppSettings {
    const s = useSettingsStore.getState();
    return {
      theme: s.theme,
      language: s.language,
      analyticsOptIn: s.analyticsOptIn,
      personalizedAdsOptIn: s.personalizedAdsOptIn,
    };
  }

  getNotificationPreferences(): NotificationPreferences {
    return useNotificationPrefsStore.getState().desired;
  }

  async update(patch: Partial<AppSettings>): Promise<ApiResult<void>> {
    if (!isValidSettingsPatch(patch)) {
      return fail("INVALID_SETTINGS", "Unsupported appearance or language value.");
    }
    // The local store write IS the save (versioned, persisted, applied to the
    // document by the theme authority). Nothing to await here: a fake network
    // hop would only delay the toggle and imply a backend that does not exist.
    useSettingsStore.getState().update(patch);

    // DPDP: analytics/ads are optional purposes, so a toggle is a consent
    // decision. `recordConsentDurably` mirrors it to the server as durable
    // evidence AND queues purpose+value+noticeVersion before the POST, so a
    // device-only outcome (`synced: false`, 404 build, offline) is retried on
    // the next authenticated session instead of leaving the "recorded on your
    // account" copy untrue with nothing scheduled (W9-R1-F1).
    //
    // W10-R1-F1: a refused write is RETURNED, but the local write STANDS — it
    // is the customer's device-side choice and the queued entry replays it. The
    // caller must say "saved on this device, account copy pending" and must NOT
    // revert the switch: reverting left the queue holding a value the UI no
    // longer showed, so a later flush recorded a rejected choice.
    const consentKeys: ReadonlyArray<[keyof AppSettings, ConsentPurpose]> = [
      ["analyticsOptIn", "analytics"],
      ["personalizedAdsOptIn", "personalized_ads"],
    ];
    for (const [key, purpose] of consentKeys) {
      const value = patch[key];
      if (typeof value === "boolean") {
        const consent = await recordConsentDurably(purpose, value, "settings");
        if (!consent.success) return consent;
      }
    }
    return ok(undefined);
  }

  async updateNotifications(patch: Partial<NotificationPreferences>): Promise<ApiResult<void>> {
    const uid = currentScopedUid();
    if (!uid) {
      return fail("unauthenticated", notificationFailureMessage("unauthenticated"));
    }

    const store = useNotificationPrefsStore.getState();
    if (store.uid !== uid) {
      await store.hydrateForUid(uid);
    }

    const before = useNotificationPrefsStore.getState().desired;
    // A permission prompt is only allowed on an explicit OFF→ON toggle
    // (contract C-03), never while booting or while turning something off.
    const turnedOn = (Object.keys(patch) as Array<keyof NotificationPreferences>).some(
      (key) => patch[key] === true && before[key] === false,
    );

    const entries = Object.entries(patch) as Array<
      [keyof NotificationPreferences, boolean | undefined]
    >;
    if (turnedOn) {
      // Must run inside the toggle's user gesture — awaiting the save first
      // can lose the browser's transient activation and suppress the prompt.
      void requestPushPermissions();
    }
    for (const [key, value] of entries) {
      if (typeof value === "boolean") {
        await useNotificationPrefsStore.getState().setPreference(key, value);
      }
    }

    const state = useNotificationPrefsStore.getState();
    if (state.status === "synced") return ok(undefined);
    if (state.status === "pending") {
      return fail("not_synced", notificationFailureMessage(state.errorCode ?? "offline"), true);
    }
    if (state.status === "conflict") {
      return fail("conflict", notificationFailureMessage("conflict"));
    }
    if (state.status === "error") {
      const code = state.errorCode ?? "server";
      return fail(code, notificationFailureMessage(code));
    }
    return ok(undefined);
  }
}

export const settingsRepository = new SettingsRepository();
