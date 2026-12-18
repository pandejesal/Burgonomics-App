/** @vitest-environment jsdom */
/**
 * W10-R1-F1 — a refused consent write must leave ONE story on the device.
 *
 * The Settings toggle used to revert while `consentPending` kept the rejected
 * value queued, so the next authenticated flush recorded a choice the screen
 * had "rejected". The toggle is now device-first like the banner: the local
 * write and the queued retry stand together, and only the account copy is
 * reported as pending. These tests drive the real queue against a mocked
 * consent ledger, so they pin what is actually persisted and replayed.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  recordConsent: vi.fn(),
  uid: { current: "user-1" as string | null },
  authHandlers: [] as Array<(uid: string | null) => void>,
}));

vi.mock("@/features/settings/services/consentService", () => ({
  CONSENT_NOTICE_VERSION: "2026-12-14",
  recordConsent: mocks.recordConsent,
}));
vi.mock("@/features/auth/utils/scopedPersistence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/auth/utils/scopedPersistence")>()),
  currentScopedUid: () => mocks.uid.current,
  onAuthUidChange: (handler: (uid: string | null) => void) => {
    mocks.authHandlers.push(handler);
    return () => undefined;
  },
}));
vi.mock("@/features/notifications/services/notificationsService", () => ({
  notificationsService: { updateNotificationPreferences: vi.fn() },
}));
vi.mock("@/shared/platform/pushNotifications", () => ({
  requestPushPermissions: vi.fn(),
}));

import { SettingsRepository } from "./SettingsRepository";
import { useSettingsStore } from "@/features/settings/state/settingsStore";
import {
  flushPendingConsentSync,
  isConsentSyncPending,
  pendingConsentPurposes,
  queuePendingConsent,
} from "@/features/settings/services/consentPending";

const QUEUE_KEY = "burg.dpdp_consent_pending_sync";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const synced = { success: true as const, data: { synced: true } };
const deviceOnly = { success: true as const, data: { synced: false } };
const refused = {
  success: false as const,
  error: {
    code: "CONSENT_SYNC_FAILED",
    message: "Couldn't save that privacy choice. Please try again.",
    retryable: true,
  },
};

function storedEntries(): Array<Record<string, unknown>> {
  const raw = localStorage.getItem(QUEUE_KEY);
  if (!raw || raw === "true") return [];
  return (JSON.parse(raw) as { entries: Array<Record<string, unknown>> }).entries;
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  mocks.recordConsent.mockReset();
  mocks.recordConsent.mockResolvedValue(synced);
  mocks.uid.current = "user-1";
  useSettingsStore.getState().reset();
});

describe("a refused consent write keeps the device choice and the retry", () => {
  it("keeps the switch value AND queues the same value for replay", async () => {
    mocks.recordConsent.mockResolvedValueOnce(refused);

    const res = await new SettingsRepository().update({ analyticsOptIn: true });

    // The caller is told the account copy did not land…
    expect(res.success).toBe(false);
    // …while the device choice stands (no contradictory revert)…
    expect(useSettingsStore.getState().analyticsOptIn).toBe(true);
    // …and the queue holds exactly that value, ready to replay.
    expect(pendingConsentPurposes()).toEqual(["analytics"]);
    expect(storedEntries()[0]).toMatchObject({
      purpose: "analytics",
      granted: true,
      method: "settings",
      uid: "user-1",
    });
  });

  it("replays the refused value on the next authenticated flush and clears it", async () => {
    mocks.recordConsent.mockResolvedValueOnce(refused);
    await new SettingsRepository().update({ personalizedAdsOptIn: true });
    expect(isConsentSyncPending()).toBe(true);

    mocks.recordConsent.mockClear();
    mocks.recordConsent.mockResolvedValue(synced);
    await flushPendingConsentSync();

    expect(mocks.recordConsent).toHaveBeenCalledTimes(1);
    expect(mocks.recordConsent).toHaveBeenCalledWith(
      "personalized_ads",
      true,
      "settings",
      "2026-12-14",
      "user-1",
    );
    expect(isConsentSyncPending()).toBe(false);
    // The device still shows the choice that was just recorded.
    expect(useSettingsStore.getState().personalizedAdsOptIn).toBe(true);
  });

  it("never replays a value the customer has since changed back", async () => {
    // First attempt is refused → queued ON.
    mocks.recordConsent.mockResolvedValueOnce(refused);
    await new SettingsRepository().update({ analyticsOptIn: true });
    expect(storedEntries()[0]).toMatchObject({ granted: true });

    // The customer turns it back off; the ledger accepts it this time.
    mocks.recordConsent.mockResolvedValueOnce(synced);
    const off = await new SettingsRepository().update({ analyticsOptIn: false });

    expect(off.success).toBe(true);
    expect(useSettingsStore.getState().analyticsOptIn).toBe(false);
    expect(isConsentSyncPending()).toBe(false);

    mocks.recordConsent.mockClear();
    await flushPendingConsentSync();
    // Nothing stale is replayed: the rejected ON is gone with its successor.
    expect(mocks.recordConsent).not.toHaveBeenCalled();
  });

  it("still reports a device-only success without a queue complaint", async () => {
    mocks.recordConsent.mockResolvedValueOnce(deviceOnly);

    const res = await new SettingsRepository().update({ analyticsOptIn: true });

    expect(res.success).toBe(true);
    expect(useSettingsStore.getState().analyticsOptIn).toBe(true);
    expect(pendingConsentPurposes()).toEqual(["analytics"]);
  });

  // W11-R1-F1: a cross-tab switch can make the POST identity differ from the
  // queued entry's uid; the service then answers synced:false. The entry must
  // stay under ITS account, never be claimed or cleared by the other one.
  it("keeps a mismatched entry under its own account for a later flush", async () => {
    mocks.recordConsent.mockResolvedValueOnce(deviceOnly);
    await new SettingsRepository().update({ analyticsOptIn: true });

    expect(storedEntries()[0]).toMatchObject({ uid: "user-1", purpose: "analytics" });

    mocks.uid.current = "user-2";
    mocks.recordConsent.mockClear();
    await flushPendingConsentSync();

    expect(mocks.recordConsent).not.toHaveBeenCalled();
    expect(storedEntries()[0]).toMatchObject({ uid: "user-1", purpose: "analytics" });
  });

  // W12-R1-F3: the in-flight latch used to be ONE promise regardless of the
  // signed-in account. If A's pass was in flight when B signed in, B's flush
  // joined A's pass and B's queued entries waited for the NEXT auth event.
  it("runs account B's pass after account A's in-flight pass settles", async () => {
    mocks.uid.current = "user-1";
    queuePendingConsent("analytics", true, "settings");
    mocks.uid.current = "user-2";
    queuePendingConsent("personalized_ads", true, "settings");

    const inFlight = deferred<unknown>();
    mocks.recordConsent.mockReturnValueOnce(inFlight.promise);

    mocks.uid.current = "user-1";
    const passA = flushPendingConsentSync();
    expect(mocks.recordConsent).toHaveBeenCalledTimes(1);
    expect(mocks.recordConsent).toHaveBeenNthCalledWith(
      1,
      "analytics",
      true,
      "settings",
      "2026-12-14",
      "user-1",
    );

    mocks.uid.current = "user-2";
    const passB = flushPendingConsentSync();
    // B never joins A's pass: no second POST while A is still in flight.
    expect(mocks.recordConsent).toHaveBeenCalledTimes(1);

    inFlight.resolve(synced);
    await passA;
    await passB;

    expect(mocks.recordConsent).toHaveBeenCalledTimes(2);
    expect(mocks.recordConsent).toHaveBeenNthCalledWith(
      2,
      "personalized_ads",
      true,
      "settings",
      "2026-12-14",
      "user-2",
    );
    expect(isConsentSyncPending()).toBe(false);
  });

  it("shares one pass between overlapping flushes for the same account", async () => {
    mocks.uid.current = "user-1";
    queuePendingConsent("analytics", true, "settings");

    const inFlight = deferred<unknown>();
    mocks.recordConsent.mockReturnValueOnce(inFlight.promise);

    const first = flushPendingConsentSync();
    const second = flushPendingConsentSync();
    expect(second).toBe(first);
    expect(mocks.recordConsent).toHaveBeenCalledTimes(1);

    inFlight.resolve(synced);
    await Promise.all([first, second]);
    expect(mocks.recordConsent).toHaveBeenCalledTimes(1);
    expect(isConsentSyncPending()).toBe(false);
  });
});
