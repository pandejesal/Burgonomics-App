/** @vitest-environment jsdom */
/**
 * W9-R1-F1 / W9-R1-F2 — a consent decision that only reached the device must
 * be QUEUED and replayed, for every purpose, not just the banner's accept.
 *
 * Pre-fix, `SettingsRepository.update` mirrored the two optional-purpose
 * toggles to `/consent/record`, got `{ synced: false }` back (signed out / 404
 * build / offline) and returned success: the Settings screen kept claiming the
 * choice was "recorded on your account as consent evidence" with nothing
 * scheduled to make that true. The banner also set its pending flag only AFTER
 * the POST settled, so closing the tab mid-request lost the evidence.
 *
 * These tests drive the real queue against a mocked `recordConsent`, so the
 * assertion is about what is actually persisted and replayed.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  recordConsent: vi.fn(),
  uid: { current: null as string | null },
  authHandlers: [] as Array<(uid: string | null) => void>,
}));

vi.mock("../src/features/settings/services/consentService", () => ({
  CONSENT_NOTICE_VERSION: "2026-12-14",
  recordConsent: mocks.recordConsent,
}));

vi.mock("../src/features/auth/utils/scopedPersistence", () => ({
  currentScopedUid: () => mocks.uid.current,
  onAuthUidChange: (handler: (uid: string | null) => void) => {
    mocks.authHandlers.push(handler);
    return () => {};
  },
}));

const KEY = "burg.dpdp_consent_pending_sync";

const synced = { success: true as const, data: { synced: true } };
const deviceOnly = { success: true as const, data: { synced: false } };

// Static imports (not dynamic): the queue is a singleton with an in-flight
// latch, and `vi.mock` is hoisted above these, so the mocked consent ledger is
// what the queue talks to.
import * as pending from "../src/features/settings/services/consentPending";
import { SettingsRepository } from "../src/features/settings/repositories/SettingsRepository";

function storedEntries(): Array<Record<string, unknown>> {
  const raw = localStorage.getItem(KEY);
  if (!raw || raw === "true") return [];
  return (JSON.parse(raw) as { entries: Array<Record<string, unknown>> }).entries;
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  mocks.recordConsent.mockReset();
  mocks.recordConsent.mockResolvedValue(synced);
  mocks.uid.current = null;
  mocks.authHandlers.length = 0;
});

describe("device-only consent is queued, not dropped", () => {
  it("queues the analytics purpose when the ledger answers synced:false", async () => {
    mocks.uid.current = "user-1";
    mocks.recordConsent.mockResolvedValueOnce(deviceOnly);

    const res = await new SettingsRepository().update({ analyticsOptIn: true });

    // The toggle itself is a real local success…
    expect(res.success).toBe(true);
    // …and the account copy is queued with everything the replay needs.
    expect(pending.pendingConsentPurposes()).toEqual(["analytics"]);
    expect(storedEntries()[0]).toMatchObject({
      purpose: "analytics",
      granted: true,
      method: "settings",
      noticeVersion: "2026-12-14",
      uid: "user-1",
    });
  });

  it("a server-confirmed toggle leaves nothing queued", async () => {
    mocks.uid.current = "user-1";

    const res = await new SettingsRepository().update({ personalizedAdsOptIn: true });

    expect(res.success).toBe(true);
    expect(pending.isConsentSyncPending()).toBe(false);
  });

  it("POSTs exactly one analytics record on the auth UID change", async () => {
    // A guest decision, then the account appears (sign-in).
    mocks.uid.current = null;
    mocks.recordConsent.mockResolvedValueOnce(deviceOnly);
    await pending.recordConsentDurably("analytics", true, "settings");
    expect(pending.isConsentSyncPending()).toBe(true);

    mocks.recordConsent.mockClear();
    mocks.recordConsent.mockResolvedValue(synced);
    mocks.uid.current = "user-1";
    for (const handler of mocks.authHandlers) handler("user-1");
    // Join the pass the listener started; a second caller must not add a POST.
    await pending.flushPendingConsentSync();

    expect(mocks.recordConsent).toHaveBeenCalledTimes(1);
    expect(mocks.recordConsent).toHaveBeenCalledWith(
      "analytics",
      true,
      "settings",
      "2026-12-14",
      "user-1",
    );
    expect(pending.isConsentSyncPending()).toBe(false);
  });

  it("dedupes overlapping authenticated flushes into one POST per purpose", async () => {
    pending.queuePendingConsent("analytics", false, "settings");
    mocks.uid.current = "user-1";
    let release: (value: unknown) => void = () => {};
    mocks.recordConsent.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );

    const first = pending.flushPendingConsentSync();
    const second = pending.flushPendingConsentSync();
    release(synced);
    await Promise.all([first, second]);

    expect(mocks.recordConsent).toHaveBeenCalledTimes(1);
    expect(pending.isConsentSyncPending()).toBe(false);
  });

  it("keeps the latest choice per purpose instead of piling up evidence", async () => {
    mocks.uid.current = "user-1";
    mocks.recordConsent.mockResolvedValue(deviceOnly);

    await pending.recordConsentDurably("analytics", true, "settings");
    await pending.recordConsentDurably("analytics", false, "settings");

    expect(pending.pendingConsentPurposes()).toEqual(["analytics"]);
    expect(storedEntries()).toHaveLength(1);
    expect(storedEntries()[0].granted).toBe(false);
  });

  it("attributes a guest choice to the first account and never replays it to another", async () => {
    mocks.uid.current = null;
    mocks.recordConsent.mockResolvedValue(deviceOnly);
    await pending.recordConsentDurably("analytics", true, "settings");

    mocks.uid.current = "user-a";
    await pending.flushPendingConsentSync();
    // Still device-only, but now claimed by user-a.
    expect(pending.isConsentSyncPending()).toBe(true);
    expect(storedEntries()[0].uid).toBe("user-a");

    mocks.recordConsent.mockClear();
    mocks.uid.current = "user-b";
    await pending.flushPendingConsentSync();
    expect(mocks.recordConsent).not.toHaveBeenCalled();
  });
});

describe("the banner's pending evidence survives the request", () => {
  it("is observable while the POST is still unresolved, then clears on synced:true", async () => {
    let release: (value: unknown) => void = () => {};
    mocks.recordConsent.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );

    const inFlight = pending.recordConsentDurably("essential", true, "banner");
    // W9-R1-F2: queued BEFORE the request settles — a tab closed now keeps it.
    expect(pending.isConsentSyncPending()).toBe(true);
    expect(pending.pendingConsentPurposes()).toEqual(["essential"]);

    release(synced);
    await inFlight;
    expect(pending.isConsentSyncPending()).toBe(false);
  });

  it("survives a reload (legacy flag included) and replays the essential accept", async () => {
    // W8-R1-F1 wrote a bare "true"; an upgrade must still flush it.
    localStorage.setItem(KEY, "true");
    expect(pending.isConsentSyncPending()).toBe(true);

    mocks.uid.current = "user-1";
    await pending.flushPendingConsentSync();

    expect(mocks.recordConsent).toHaveBeenCalledWith("essential", true, "banner", null, "user-1");
    expect(pending.isConsentSyncPending()).toBe(false);
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it("never clears a refusal that is still retryable", async () => {
    mocks.uid.current = "user-1";
    mocks.recordConsent.mockResolvedValue({
      success: false,
      error: { code: "CONSENT_SYNC_FAILED", message: "Try again.", retryable: true },
    });

    await pending.recordConsentDurably("essential", true, "banner");

    expect(pending.isConsentSyncPending()).toBe(true);
    expect(pending.pendingConsentPurposes()).toEqual(["essential"]);
  });
});
