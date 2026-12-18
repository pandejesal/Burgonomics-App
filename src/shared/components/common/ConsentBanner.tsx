import * as React from "react";
import { Link } from "@tanstack/react-router";
import { ShieldCheck, X } from "lucide-react";
import { fail, type ApiResult } from "@/core/network/http";
import type { ConsentSyncOutcome } from "@/features/settings/services/consentService";
import { onAuthUidChange } from "@/features/auth/utils/scopedPersistence";
import { AppButton } from "./AppButton";
import { Text } from "./Text";

/**
 * Affirmative DPDP consent. Written ONLY by "Accept & Continue" — pressing
 * X (dismiss) must never populate this key, or a dismissal would be
 * recorded as consent the customer never gave.
 */
export const CONSENT_KEY = "burg.dpdp_consent_granted";

/** Per-tab dismissal flag written by X. Session-only; never consent. */
export const CONSENT_DISMISS_KEY = "burg.dpdp_consent_dismissed";

/**
 * Device flag: the local consent stands, but the account-scoped server record
 * did not land (retryable failure, or the visitor was signed out). It is
 * flushed on the next authenticated session instead of being forgotten.
 */
export const CONSENT_PENDING_SYNC_KEY = "burg.dpdp_consent_pending_sync";

function hasStorage(kind: "localStorage" | "sessionStorage"): boolean {
  return typeof window !== "undefined" && !!window[kind];
}

/** True once the customer affirmatively accepted via "Accept & Continue". */
export function hasGrantedConsent(): boolean {
  return hasStorage("localStorage") && !!window.localStorage.getItem(CONSENT_KEY);
}

/** True when X was pressed during this browser session/tab. */
export function isDismissedThisSession(): boolean {
  return hasStorage("sessionStorage") && !!window.sessionStorage.getItem(CONSENT_DISMISS_KEY);
}

/** True while the device consent still needs a server-side record. */
export function isConsentSyncPending(): boolean {
  return hasStorage("localStorage") && !!window.localStorage.getItem(CONSENT_PENDING_SYNC_KEY);
}

function setConsentSyncPending(pending: boolean): void {
  if (!hasStorage("localStorage")) return;
  try {
    if (pending) window.localStorage.setItem(CONSENT_PENDING_SYNC_KEY, "true");
    else window.localStorage.removeItem(CONSENT_PENDING_SYNC_KEY);
  } catch {
    // Quota/private-mode: the device flag is best-effort bookkeeping only.
  }
}

/**
 * Mirrors the device consent to the signed-in account. A signed-out visitor
 * (recordConsent answers `{ synced: false }`) or a 404 build keeps the local
 * choice AND the pending flag: the next authenticated session retries rather
 * than silently dropping the evidence. Only a server-confirmed record clears
 * the pending flag. Any real refusal leaves it set too.
 */
async function syncConsentToServer(): Promise<ApiResult<ConsentSyncOutcome>> {
  try {
    const { recordConsent } = await import("@/features/settings/services/consentService");
    const res = await recordConsent("essential", true, "banner");
    if (res.success) {
      // W8-R1-F1: a local-only write (signed out / 404 build) is not proof the
      // account record landed — keep the flag so the next authenticated
      // session flushes exactly that record.
      setConsentSyncPending(!res.data.synced);
      return res;
    }
    setConsentSyncPending(true);
    return res;
  } catch {
    setConsentSyncPending(true);
    return fail(
      "CONSENT_SYNC_FAILED",
      "Your choice is saved on this device, but we couldn't save it to your account. Please try again.",
      true,
    );
  }
}

/**
 * "Accept & Continue" — the only action that records consent.
 *
 * The device flag is written synchronously (the choice is real on this device)
 * and the returned promise carries the SERVER-SYNC outcome: callers must render
 * a retryable failure instead of hiding the banner as if the account record
 * had been written (W7-R1-F6 — the result used to be discarded entirely).
 * A local-only success (`synced: false`) hides the notice — the customer has
 * answered — while the pending flag survives for the next authenticated flush.
 */
export function grantConsent(): Promise<ApiResult<ConsentSyncOutcome>> {
  if (hasStorage("localStorage")) window.localStorage.setItem(CONSENT_KEY, "true");
  return syncConsentToServer();
}

/**
 * Retries a consent that only made it to the device. Called on the next
 * authenticated session (sign-in after a signed-out accept, or a later launch).
 *
 * W8-R1-F1: auth listeners can fire more than once for the same session (token
 * refresh), and the first flush may still be in flight. Concurrent callers
 * share the one POST; the flag is only cleared by a server-confirmed record.
 */
let flushInFlight: Promise<void> | null = null;

export async function flushPendingConsentSync(): Promise<void> {
  if (!isConsentSyncPending()) return;
  if (flushInFlight) return flushInFlight;
  flushInFlight = (async () => {
    try {
      await syncConsentToServer();
    } finally {
      flushInFlight = null;
    }
  })();
  return flushInFlight;
}

// A consent recorded while signed out (or while the ledger was unreachable)
// must reach the account as soon as one exists.
onAuthUidChange((uid) => {
  if (!uid) return;
  void flushPendingConsentSync();
});

/** X — hides the banner for this session only; records NO consent. */
export function dismissForSession(): void {
  if (hasStorage("sessionStorage")) window.sessionStorage.setItem(CONSENT_DISMISS_KEY, "true");
}

export interface ConsentBannerProps {
  /** `inline` keeps the notice in document flow; other screens keep the floating default. */
  placement?: "overlay" | "inline";
}

export function ConsentBanner({ placement = "overlay" }: ConsentBannerProps) {
  // Checked at first render (static SPA — no SSR hydration to mismatch):
  // already consented → never show; dismissed this session → stay hidden
  // until the session ends, at which point the notice appears again.
  const [visible, setVisible] = React.useState(
    () => typeof window !== "undefined" && !hasGrantedConsent() && !isDismissedThisSession(),
  );
  const [saving, setSaving] = React.useState(false);
  const [syncError, setSyncError] = React.useState<string | null>(null);

  const handleAccept = async () => {
    if (saving) return;
    setSaving(true);
    setSyncError(null);
    const res = await grantConsent();
    setSaving(false);
    if (res.success) {
      // Confirmed by the server or device-only: either way the customer has
      // answered, so the notice goes away. `synced: false` keeps the pending
      // flag set (see syncConsentToServer) — flushing is silent, not an error.
      setVisible(false);
      return;
    }
    // The local choice is kept, the account copy is NOT: keep the notice on
    // screen with the reason and a retry, and never claim it was recorded.
    setSyncError(res.error.message);
  };

  const handleDismiss = () => {
    dismissForSession();
    setVisible(false);
  };

  if (!visible) return null;

  return (
    <aside
      aria-label="Privacy Notice"
      className={
        placement === "inline"
          ? "mx-4 max-w-[480px] rounded-2xl border border-divider bg-surface p-4 shadow-low"
          : "fixed bottom-36 left-4 right-4 z-[60] mx-auto max-w-[480px] rounded-2xl border border-divider bg-surface p-4 shadow-xl backdrop-blur-lg"
      }
    >
      <div className="flex items-start gap-3">
        <div className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-primary/10 text-primary">
          <ShieldCheck className="h-5 w-5" aria-hidden />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between">
            <Text variant="titleMedium" className="font-semibold text-text-primary">
              Your Privacy Matters
            </Text>
            <button
              onClick={handleDismiss}
              className="-m-2 grid h-11 w-11 shrink-0 place-items-center text-text-secondary hover:text-text-primary"
              aria-label="Dismiss privacy banner"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <Text variant="caption" tone="secondary" className="mt-1 leading-relaxed">
            We keep essential data on your device — your sign-in session, cart and this privacy
            choice — and process your order and payment details to fulfil your orders, in line with
            the India DPDP Act. We don&apos;t set advertising cookies. Learn more in our{" "}
            <Link to="/privacy" className="text-primary underline">
              Privacy Policy
            </Link>{" "}
            and{" "}
            <Link to="/terms" className="text-primary underline">
              Terms
            </Link>
            .
          </Text>
          {syncError ? (
            <p
              role="alert"
              data-testid="consent-sync-error"
              className="mt-2 type-caption font-medium text-error"
            >
              {syncError}
            </p>
          ) : null}
          <div className="mt-3 flex items-center gap-2">
            <AppButton
              size="sm"
              variant="cta"
              onClick={() => void handleAccept()}
              loading={saving}
              loadingLabel="Saving your privacy choice…"
            >
              Accept & Continue
            </AppButton>
          </div>
        </div>
      </div>
    </aside>
  );
}
