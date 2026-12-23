/** @vitest-environment jsdom */
/**
 * A server that keeps answering "synced" with NORMALISED preferences makes
 * `preferencesEqual(desired, result.prefs)` never true. The old flush loop
 * re-POSTed with a fresh mutationId forever (no attempt cap). It now stops
 * after a bounded number of attempts and says so, instead of hammering the API.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const svc = vi.hoisted(() => ({ updatePreferences: vi.fn() }));
vi.mock("@/features/notifications/services/notificationsService", () => ({
  notificationsService: { updatePreferences: svc.updatePreferences },
}));

import { useNotificationPrefsStore } from "./notificationPrefsStore";
import { NOTIFICATION_PREFERENCE_KEYS } from "../models";

const defaults = {
  offers: true,
  orderUpdates: true,
  announcements: false,
  supportReplies: true,
};

beforeEach(() => {
  // `hydrateForUid` would read the server; set the store directly instead.
  localStorage.clear();
  useNotificationPrefsStore.setState({
    uid: "uid_converge",
    desired: { ...defaults },
    acknowledged: { ...defaults },
    version: 1,
    status: "idle",
    pendingMutationId: null,
    conflict: null,
    errorCode: null,
    usingDefaults: false,
  });
  svc.updatePreferences.mockReset();
  // "synced", but the returned prefs are always the OLD defaults: convergence
  // is impossible for the client's desired values.
  svc.updatePreferences.mockResolvedValue({
    status: "synced",
    prefs: { ...defaults },
    version: 2,
    currentVersion: 2,
    currentPrefs: { ...defaults },
  });
});

describe("notification preference flush convergence cap", () => {
  it("stops after a bounded number of attempts and reports not_converging", async () => {
    await useNotificationPrefsStore.getState().setPreference("announcements", true);

    expect(svc.updatePreferences).toHaveBeenCalledTimes(5);
    const state = useNotificationPrefsStore.getState();
    expect(state.status).toBe("pending");
    expect(state.errorCode).toBe("not_converging");
    // The outbox text still holds the thing the server did not accept.
    expect(state.desired.announcements).toBe(true);
  });

  it("records a converged save normally", async () => {
    const desired = { ...defaults, announcements: true };
    svc.updatePreferences.mockImplementation(async ({ prefs }: { prefs: typeof desired }) => ({
      status: "synced",
      prefs,
      version: 3,
      currentVersion: 3,
      currentPrefs: prefs,
    }));
    await useNotificationPrefsStore.getState().setPreference("announcements", true);
    expect(svc.updatePreferences).toHaveBeenCalledTimes(1);
    expect(useNotificationPrefsStore.getState().status).toBe("synced");
    expect(NOTIFICATION_PREFERENCE_KEYS).toContain("announcements");
    expect(useNotificationPrefsStore.getState().acknowledged.announcements).toBe(true);
  });
});
