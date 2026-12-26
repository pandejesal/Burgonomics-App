/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  pushStatus: {
    enabled: true,
    permission: "granted" as "granted" | "denied" | "default" | "unsupported",
    listenerAttached: true,
  },
  updateNotifications: vi.fn(async (_patch: Record<string, unknown>) => ({
    success: true as const,
    data: undefined,
  })),
  updatePreferences: vi.fn(async () => ({
    status: "synced" as const,
    exists: true,
    version: 1,
    prefs: { offers: false, orderUpdates: true, announcements: false, supportReplies: true },
    replicated: false,
    stale: false,
  })),
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: Record<string, unknown>) => ({ options }),
  useNavigate: () => vi.fn(async () => undefined),
  Link: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
}));
vi.mock("@/features/auth/components/ProtectedRoute", () => ({
  ProtectedRoute: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock("@/shared/layouts/AppShell", () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => <main>{children}</main>,
}));
vi.mock("@/features/settings/repositories/SettingsRepository", () => ({
  settingsRepository: {
    update: vi.fn(async () => ({ success: true as const, data: undefined })),
    updateNotifications: mocks.updateNotifications,
  },
}));
vi.mock("@/features/profile/repositories/ProfileRepository", () => ({
  profileRepository: { requestAccountDeletion: vi.fn() },
}));
vi.mock("@/features/notifications/services/notificationsService", () => ({
  notificationsService: {
    updatePreferences: mocks.updatePreferences,
    getPreferences: vi.fn(),
  },
}));
vi.mock("@/shared/platform/pushNotifications", () => ({
  getPushStatusSnapshot: () => mocks.pushStatus,
  subscribePushStatus: () => () => undefined,
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { Route } from "./profile.settings";
import { useNotificationPrefsStore } from "@/features/settings/state/notificationPrefsStore";

const Page = (Route as unknown as { options: { component: React.ComponentType } }).options
  .component;
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement;
let root: Root;

const DEFAULT_PREFS = {
  offers: true,
  orderUpdates: true,
  announcements: false,
  supportReplies: true,
};

function switchByLabel(label: string): HTMLElement {
  const el = Array.from(container.querySelectorAll<HTMLElement>('[role="switch"]')).find((s) => {
    const id = s.getAttribute("aria-labelledby");
    return id ? document.getElementById(id)?.textContent === label : false;
  });
  if (!el) throw new Error(`switch not found: ${label}`);
  return el;
}

beforeEach(() => {
  localStorage.clear();
  mocks.pushStatus = { enabled: true, permission: "granted", listenerAttached: true };
  mocks.updateNotifications.mockReset();
  mocks.updateNotifications.mockResolvedValue({ success: true, data: undefined });
  mocks.updatePreferences.mockReset();
  mocks.updatePreferences.mockResolvedValue({
    status: "synced",
    exists: true,
    version: 1,
    prefs: { offers: false, orderUpdates: true, announcements: false, supportReplies: true },
    replicated: false,
    stale: false,
  });
  useNotificationPrefsStore.setState({
    uid: "uid_notif_settings",
    desired: { ...DEFAULT_PREFS },
    acknowledged: { ...DEFAULT_PREFS },
    version: 1,
    status: "synced",
    pendingMutationId: null,
    conflict: null,
    errorCode: null,
    legacyDecision: "declined",
    legacyCandidate: null,
    usingDefaults: false,
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("profile.settings — device notification controls", () => {
  it("renders the Support replies toggle and sends the real supportReplies patch", async () => {
    act(() => root.render(<Page />));
    const sw = switchByLabel("Support replies");
    expect(sw.getAttribute("data-state")).toBe("checked");

    await act(async () => {
      sw.click();
    });
    expect(mocks.updateNotifications).toHaveBeenCalledWith({ supportReplies: false });
  });

  it("shows blocked notice instead of 'Saved to your account.' when browser permission is denied", () => {
    mocks.pushStatus = { enabled: true, permission: "denied", listenerAttached: false };
    act(() => root.render(<Page />));

    expect(container.textContent).toContain("Notifications are blocked");
    expect(container.textContent).not.toContain("Saved to your account.");
  });

  it("shows unsupported notice before any save completes", () => {
    useNotificationPrefsStore.setState({ status: "idle", usingDefaults: true });
    mocks.pushStatus = { enabled: true, permission: "unsupported", listenerAttached: false };
    act(() => root.render(<Page />));

    expect(container.textContent).toContain("Using default notification settings.");
    expect(container.textContent).toContain("This browser can't show notifications");
  });

  it("shows 'Saved to your account.' when synced and push is connected", () => {
    act(() => root.render(<Page />));

    expect(container.textContent).toContain("Saved to your account.");
    expect(container.textContent).not.toContain("Notifications are blocked");
  });

  it("renders legacy migration prompt only when pending and preserves explicit false without mutating burg.settings", async () => {
    const legacyRaw = JSON.stringify({ state: { notifications: { offers: false } } });
    localStorage.setItem("burg.settings", legacyRaw);

    act(() => root.render(<Page />));
    expect(container.querySelector('[data-testid="legacy-notification-prefs-prompt"]')).toBeNull();

    act(() => {
      useNotificationPrefsStore.setState({
        legacyDecision: "pending",
        legacyCandidate: { offers: false },
      });
    });
    const prompt = container.querySelector('[data-testid="legacy-notification-prefs-prompt"]');
    expect(prompt).not.toBeNull();

    const importBtn = Array.from(prompt!.querySelectorAll("button")).find(
      (b) => b.textContent === "Import settings",
    )!;
    await act(async () => {
      importBtn.click();
    });

    expect(useNotificationPrefsStore.getState().legacyDecision).toBe("claimed");
    expect(useNotificationPrefsStore.getState().desired.offers).toBe(false);
    expect(mocks.updatePreferences).toHaveBeenCalledTimes(1);
    expect(mocks.updatePreferences).toHaveBeenCalledWith(
      expect.objectContaining({
        prefs: expect.objectContaining({ offers: false }),
      }),
    );
    expect(localStorage.getItem("burg.settings")).toBe(legacyRaw);
  });

  it("records per-uid decline without mutating burg.settings", () => {
    const legacyRaw = JSON.stringify({ state: { notifications: { offers: false } } });
    localStorage.setItem("burg.settings", legacyRaw);
    useNotificationPrefsStore.setState({
      legacyDecision: "pending",
      legacyCandidate: { offers: false },
    });

    act(() => root.render(<Page />));
    const keepBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent === "Keep defaults",
    )!;
    act(() => {
      keepBtn.click();
    });

    expect(useNotificationPrefsStore.getState().legacyDecision).toBe("declined");
    expect(useNotificationPrefsStore.getState().legacyCandidate).toBeNull();
    expect(container.querySelector('[data-testid="legacy-notification-prefs-prompt"]')).toBeNull();
    expect(localStorage.getItem("burg.settings")).toBe(legacyRaw);
  });
});
