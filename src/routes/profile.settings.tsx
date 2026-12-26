import * as React from "react";
import { createFileRoute, useNavigate, Link } from "@tanstack/react-router";
import { ProtectedRoute } from "@/features/auth/components/ProtectedRoute";
import { AppShell } from "@/shared/layouts/AppShell";
import { ConfirmDialog } from "@/shared/components/common/ConfirmDialog";
import { Switch } from "@/components/ui/switch";
import { useSettingsStore } from "@/features/settings/state/settingsStore";
import { useNotificationPrefsStore } from "@/features/settings/state/notificationPrefsStore";
import { settingsRepository } from "@/features/settings/repositories/SettingsRepository";
import { profileRepository } from "@/features/profile/repositories/ProfileRepository";
import { purgeScopedLocalCaches } from "@/features/auth/utils/scopedPersistence";
import { ThemePreferenceControl } from "@/features/settings/components/ThemePreferenceControl";
import {
  NotificationPushStatusNotice,
  NotificationSyncNotice,
  isPushUnavailable,
  pushUnavailableMessage,
} from "@/features/settings/components/NotificationSyncNotice";
import { getPushStatusSnapshot, subscribePushStatus } from "@/shared/platform/pushNotifications";
import type { ThemePreference } from "@/features/settings/models";
import { toast } from "sonner";
import { APP } from "@/core/constants/app";

export const Route = createFileRoute("/profile/settings")({
  head: () => ({
    meta: [
      { title: "Settings — Burgonomics" },
      { name: "description", content: "App preferences, theme and privacy controls." },
    ],
  }),
  component: Page,
});

function Page() {
  return (
    <ProtectedRoute>
      <Body />
    </ProtectedRoute>
  );
}

function Body() {
  const navigate = useNavigate();
  const settings = useSettingsStore();
  const notificationPrefs = useNotificationPrefsStore();
  const pushStatus = React.useSyncExternalStore(
    subscribePushStatus,
    getPushStatusSnapshot,
    getPushStatusSnapshot,
  );
  const pushBlocked = isPushUnavailable(pushStatus);
  const pushBlockedMessage = pushUnavailableMessage(pushStatus);
  const [confirmDelete, setConfirmDelete] = React.useState(false);
  // In-flight flag: a second confirm (the dialog can be reopened) used to fire
  // a second DELETE and then toast a false failure after the first succeeded.
  // The ref is the synchronous guard — React state lands after the tick, so two
  // clicks in the same frame would both pass a `deleting` state check.
  const [deleting, setDeleting] = React.useState(false);
  const deletingRef = React.useRef(false);
  const [actionError, setActionError] = React.useState<string | null>(null);
  const [reauthNeeded, setReauthNeeded] = React.useState(false);
  const [themeError, setThemeError] = React.useState<string | null>(null);
  const [consentError, setConsentError] = React.useState<string | null>(null);
  // Sequence guards: only the latest save for a control may revert on
  // failure. A stale failure must not clobber a newer successful choice.
  const themeSaveSeqRef = React.useRef(0);
  const consentSaveSeqRef = React.useRef<Record<"analyticsOptIn" | "personalizedAdsOptIn", number>>(
    {
      analyticsOptIn: 0,
      personalizedAdsOptIn: 0,
    },
  );

  const requestDelete = async () => {
    if (deletingRef.current) return;
    deletingRef.current = true;
    setDeleting(true);
    setActionError(null);
    setReauthNeeded(false);
    try {
      const res = await profileRepository.requestAccountDeletion();
      if (res.success) {
        // No timer: purge synchronously (marker-first, so an interrupted purge
        // retries at next boot) BEFORE logout triggers navigation away.
        const { useAuthStore } = await import("@/features/auth/state/authStore");
        const uid = useAuthStore.getState().user?.id;
        if (uid) purgeScopedLocalCaches(uid);
        // The pending device-token unlink record carries THIS account's uid and
        // a retry-only copy of its push token. Erasing the account must erase
        // both: the record would otherwise be replayed after the account no
        // longer exists (or silently dropped later, leaving the push binding).
        try {
          const { readPendingUnlink, clearPendingUnlink } =
            await import("@/features/notifications/services/pendingUnlink");
          const pending = readPendingUnlink();
          if (uid && pending?.uid === uid) await clearPendingUnlink();
        } catch {
          // Best effort: the boot retry drops it as different_uid/missing_token.
        }
        // State only what the server actually confirmed. The old copy claimed
        // "Order history anonymized, all personal data removed" from the
        // client, before any server-side scrub could be observed.
        toast.success("Deletion confirmed by the server.");
        await useAuthStore.getState().logout({ purgeLocalCaches: true });
      } else if (res.error.code === "REAUTH_REQUIRED") {
        // The server requires auth_time inside 5 minutes; a token refresh does
        // not move it. Signing out and back in is the re-authentication.
        setActionError("For your security, sign in again before deleting your account.");
        setReauthNeeded(true);
      } else {
        // Raw exception goes to the console only — never to the customer.
        console.error("Account deletion request failed:", res.error.message);
        setActionError("Couldn't delete your account. Please try again.");
      }
    } catch (err) {
      console.error("Account deletion request failed:", err);
      setActionError("Couldn't delete your account. Please try again.");
    } finally {
      deletingRef.current = false;
      setDeleting(false);
    }
  };

  const reauthenticateForDeletion = async () => {
    const { useAuthStore } = await import("@/features/auth/state/authStore");
    // Re-auth is NOT deletion: the server refused with REAUTH_REQUIRED and the
    // account still exists. Purging scoped caches here would irreversibly wipe
    // this user's addresses, cart, drafts and replay guards while they still
    // own the account (and might abandon the deletion after signing back in).
    // Only the successful-deletion path purges.
    await useAuthStore.getState().logout({ purgeLocalCaches: false });
    // Router navigation, not window.location.assign("/auth/login"): the
    // app is hash-routed, so a pathname assign reloads outside the hash
    // route on native and dead-ends the re-auth flow on Splash/Home.
    await navigate({ to: "/auth/login", replace: true });
  };

  const changeNotification = async (
    patch: Parameters<typeof settingsRepository.updateNotifications>[0],
  ) => {
    try {
      const res = await settingsRepository.updateNotifications(patch);
      if (!res.success) {
        // Conflict/pending states are explained (and resolvable) by the
        // NotificationSyncNotice below; toast only terminal failures here.
        const status = useNotificationPrefsStore.getState().status;
        if (status !== "conflict" && status !== "pending") {
          toast.error?.("Couldn't save that notification preference.", {
            description: res.error.message,
          });
        }
      }
    } catch {
      toast.error?.("Couldn't save that notification preference. Please try again.");
    }
  };

  const revertTheme = (previous: ThemePreference, saveSeq: number) => {
    if (themeSaveSeqRef.current !== saveSeq) return;
    useSettingsStore.getState().update({ theme: previous });
    setThemeError("Couldn't save your appearance choice. Please try again.");
  };

  const changeTheme = (theme: ThemePreference) => {
    const previous = useSettingsStore.getState().theme;
    const saveSeq = ++themeSaveSeqRef.current;
    setThemeError(null);
    void settingsRepository
      .update({ theme })
      .then((res) => {
        if (!res.success) revertTheme(previous, saveSeq);
      })
      .catch(() => revertTheme(previous, saveSeq));
  };

  const changeConsent = async (key: "analyticsOptIn" | "personalizedAdsOptIn", value: boolean) => {
    // W10-R1-F1: device-first, exactly like the consent banner. The store
    // already holds the customer's choice and `recordConsentDurably` queued it
    // BEFORE the POST, so a refused write means only the ACCOUNT copy did not
    // land. Reverting the switch used to leave the pending queue holding the
    // value the UI no longer showed — a later flush then recorded a choice the
    // screen had "rejected". The switch keeps the choice; the notice states
    // what is actually true (saved here, account copy retried).
    const saveSeq = ++consentSaveSeqRef.current[key];
    setConsentError(null);
    const landed = await settingsRepository.update({ [key]: value }).then(
      (res) => res.success,
      () => false,
    );
    if (landed) return;
    // A newer toggle owns the notice: a stale failure must not describe it.
    if (consentSaveSeqRef.current[key] !== saveSeq) return;
    setConsentError(
      "Saved on this device. We couldn't record that choice on your account yet — we'll retry the next time your account can be reached.",
    );
  };

  return (
    <AppShell title="Settings" backTo="/profile" showTabs showTopBar>
      <div className="mx-auto max-w-[560px] space-y-5 px-4 py-5">
        {/* Appearance & theme */}
        <section
          aria-labelledby="appearance-heading"
          className="space-y-4 rounded-[var(--radius-large)] border border-divider bg-surface p-5 shadow-[var(--shadow-low)]"
        >
          <div className="space-y-1">
            <h2 id="appearance-heading" className="type-title-large text-text-primary">
              Appearance
            </h2>
            <p className="type-caption text-text-secondary">
              Choose how Burgonomics looks on this device.
            </p>
          </div>

          <ThemePreferenceControl value={settings.theme} onChange={changeTheme} />

          <p className="type-caption text-text-secondary">
            System follows your device setting and updates automatically.
          </p>

          {themeError && (
            <p
              role="alert"
              className="rounded-[var(--radius-medium)] border border-error/30 bg-error/5 px-3 py-2 type-caption font-medium text-error"
            >
              {themeError}
            </p>
          )}

          <div className="flex items-center justify-between gap-4 border-t border-divider pt-4">
            <div className="min-w-0 space-y-0.5">
              <p className="type-body-medium font-medium text-text-primary">Language</p>
              <p className="type-caption text-text-secondary">English (India)</p>
            </div>
            <span className="shrink-0 rounded-full bg-bg-secondary px-3 py-1 type-label-medium text-text-secondary">
              Default
            </span>
          </div>
        </section>

        {/* Notification preferences */}
        <section
          aria-labelledby="notifications-heading"
          className="space-y-4 rounded-[var(--radius-large)] border border-divider bg-surface p-5 shadow-[var(--shadow-low)]"
        >
          <div className="space-y-1">
            <h2 id="notifications-heading" className="type-title-large text-text-primary">
              Notifications
            </h2>
            <p className="type-caption text-text-secondary">
              Choose what updates you want to receive.
            </p>
          </div>
          <div className="space-y-1">
            <ToggleRow
              label="Offers & promotions"
              description="Deals, combos and special limited drops."
              value={notificationPrefs.desired.offers}
              onChange={(v) => void changeNotification({ offers: v })}
            />
            <ToggleRow
              label="Order updates"
              description="Preparation, dispatch and live delivery tracking."
              value={notificationPrefs.desired.orderUpdates}
              onChange={(v) => void changeNotification({ orderUpdates: v })}
            />
            <ToggleRow
              label="Announcements"
              description="Product launches and store news."
              value={notificationPrefs.desired.announcements}
              onChange={(v) => void changeNotification({ announcements: v })}
            />
            <ToggleRow
              label="Support replies"
              description="Replies and status updates on your support tickets."
              value={notificationPrefs.desired.supportReplies}
              onChange={(v) => void changeNotification({ supportReplies: v })}
            />
          </div>
          {notificationPrefs.legacyDecision === "pending" && notificationPrefs.legacyCandidate && (
            <div
              role="region"
              aria-label="Earlier notification preferences"
              data-testid="legacy-notification-prefs-prompt"
              className="space-y-2 rounded-[var(--radius-medium)] border border-divider bg-bg-secondary p-3"
            >
              <p className="type-body-medium font-medium text-text-primary">
                Import your earlier notification settings?
              </p>
              <p className="type-caption text-text-secondary">
                This device has notification choices saved before account sync. Import them into
                this account or keep the defaults.
              </p>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => void notificationPrefs.claimLegacyPreferences()}
                  className="min-h-11 rounded-[var(--radius-medium)] bg-primary px-3 py-1.5 type-label-medium text-primary-foreground cursor-pointer"
                >
                  Import settings
                </button>
                <button
                  type="button"
                  onClick={() => notificationPrefs.declineLegacyPreferences()}
                  className="min-h-11 rounded-[var(--radius-medium)] border border-divider bg-surface px-3 py-1.5 type-label-medium text-text-primary cursor-pointer"
                >
                  Keep defaults
                </button>
              </div>
            </div>
          )}
          <NotificationSyncNotice
            status={notificationPrefs.status}
            errorCode={notificationPrefs.errorCode}
            canAdoptServer={
              notificationPrefs.conflict?.currentPrefs != null &&
              notificationPrefs.conflict?.currentVersion != null
            }
            pushUnavailable={pushBlocked}
            pushUnavailableMessage={pushBlockedMessage}
            usingDefaults={notificationPrefs.usingDefaults}
            onRetry={() => void notificationPrefs.retrySync()}
            onAdoptServer={() => notificationPrefs.adoptServerVersion()}
          />
          {notificationPrefs.status !== "synced" && (
            <NotificationPushStatusNotice status={pushStatus} />
          )}
        </section>

        {/* Privacy */}
        <section
          aria-labelledby="privacy-heading"
          className="space-y-4 rounded-[var(--radius-large)] border border-divider bg-surface p-5 shadow-[var(--shadow-low)]"
        >
          <div className="space-y-1">
            <h2 id="privacy-heading" className="type-title-large text-text-primary">
              Privacy & Analytics
            </h2>
            <p className="type-caption text-text-secondary">
              Your choices are saved on this device and recorded on your account as consent
              evidence. If your account can&apos;t be reached at the moment you change a choice, it
              stays saved here and is recorded on your account the next time the app can reach it —
              the app retries instead of dropping it. You can change them at any time. See the{" "}
              <Link
                to="/privacy"
                className="font-medium text-primary underline-offset-2 hover:underline"
              >
                Privacy Policy
              </Link>
              .
            </p>
          </div>
          <div className="space-y-1">
            <ToggleRow
              label="Product analytics"
              description="Saved on this device and recorded on your account as consent evidence; no analytics data is currently collected or shared."
              value={settings.analyticsOptIn}
              onChange={(v) => void changeConsent("analyticsOptIn", v)}
            />
            <ToggleRow
              label="Personalised recommendations"
              description="Saved on this device and recorded on your account as consent evidence; no personalisation data is currently collected or shared."
              value={settings.personalizedAdsOptIn}
              onChange={(v) => void changeConsent("personalizedAdsOptIn", v)}
            />
          </div>
          {consentError && (
            <p
              role="alert"
              data-testid="consent-account-sync-pending"
              className="rounded-[var(--radius-medium)] border border-warning/40 bg-warning/10 px-3 py-2 type-caption font-medium text-text-primary"
            >
              {consentError}
            </p>
          )}
        </section>

        {/* Danger zone */}
        <section
          aria-labelledby="danger-heading"
          className="space-y-3 rounded-[var(--radius-large)] border border-error/25 bg-error/5 p-5"
        >
          <h2 id="danger-heading" className="type-title-medium text-error">
            Delete account
          </h2>
          <button
            type="button"
            onClick={() => {
              if (!deleting) setConfirmDelete(true);
            }}
            disabled={deleting}
            aria-busy={deleting}
            className="min-h-[44px] rounded-[var(--radius-medium)] border border-error/30 bg-error/10 px-4 py-2 type-button-sm text-error transition-colors hover:bg-error/15 disabled:cursor-wait disabled:opacity-60"
          >
            {deleting ? "Deleting…" : "Delete account"}
          </button>
          <p className="type-caption text-text-secondary">
            Permanently deletes your account and removes personal profile data. Order records are
            anonymized for tax compliance.
          </p>
          {actionError && (
            <p
              role="alert"
              className="rounded-[var(--radius-medium)] border border-error/30 bg-surface px-3 py-2 type-caption font-medium text-error"
            >
              {actionError}
            </p>
          )}
          {reauthNeeded && (
            <button
              type="button"
              onClick={() => void reauthenticateForDeletion()}
              className="min-h-[44px] rounded-[var(--radius-medium)] bg-error px-4 py-2 type-button-sm text-white transition-colors hover:opacity-90"
            >
              Sign out and sign in again
            </button>
          )}
        </section>

        <p className="type-caption text-center text-text-secondary">
          {APP.name} v{APP.version} • 100% Pure Vegetarian
        </p>
      </div>

      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title="Delete your account?"
        description="This permanently deletes your account. Order history is anonymized; all other personal data is removed immediately. This cannot be undone."
        confirmLabel="Delete account"
        destructive
        onConfirm={() => void requestDelete()}
      />
    </AppShell>
  );
}

interface ToggleRowProps {
  label: string;
  description?: string;
  value: boolean;
  disabled?: boolean;
  trailing?: React.ReactNode;
  onChange: (v: boolean) => void;
}

function ToggleRow({ label, description, value, disabled, trailing, onChange }: ToggleRowProps) {
  const uid = React.useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const labelId = `toggle-${uid}-label`;
  const descriptionId = description ? `toggle-${uid}-description` : undefined;
  const switchId = `toggle-${uid}-switch`;
  const text = (
    <>
      <span id={labelId} className="block type-body-medium font-medium text-text-primary">
        {label}
      </span>
      {description && (
        <span id={descriptionId} className="block type-caption text-text-secondary">
          {description}
        </span>
      )}
    </>
  );
  return (
    <div className="flex min-h-[52px] items-center justify-between gap-4 border-b border-divider/70 py-2 last:border-b-0">
      <div className="min-w-0 flex-1 space-y-0.5">
        {trailing ? (
          text
        ) : (
          <label htmlFor={switchId} className="block cursor-pointer">
            {text}
          </label>
        )}
      </div>
      {trailing ?? (
        <Switch
          id={switchId}
          checked={value}
          onCheckedChange={onChange}
          disabled={disabled}
          aria-labelledby={labelId}
          aria-describedby={descriptionId}
        />
      )}
    </div>
  );
}
