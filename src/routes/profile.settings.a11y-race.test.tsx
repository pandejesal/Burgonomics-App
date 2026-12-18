/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type MockResult = { success: boolean; data?: undefined; error?: { code: string; message: string } };
const OK: MockResult = { success: true, data: undefined };
const FAIL: MockResult = { success: false, error: { code: "x", message: "nope" } };

const settingsRepositoryMock = vi.hoisted(() => ({
  update: vi.fn(async (_patch: Record<string, unknown>): Promise<MockResult> => ({
    success: true,
    data: undefined,
  })),
  updateNotifications: vi.fn(async (_p: Record<string, unknown>): Promise<MockResult> => ({
    success: true,
    data: undefined,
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
  settingsRepository: settingsRepositoryMock,
}));
vi.mock("@/features/profile/repositories/ProfileRepository", () => ({
  profileRepository: { requestAccountDeletion: vi.fn() },
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { Route } from "./profile.settings";
import { useSettingsStore } from "@/features/settings/state/settingsStore";

const Page = (Route as unknown as { options: { component: React.ComponentType } }).options
  .component;
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement;
let root: Root;

function deferredQueue() {
  const resolvers: Array<(r: MockResult) => void> = [];
  settingsRepositoryMock.update.mockImplementation((patch) => {
    useSettingsStore.getState().update(patch as never);
    return new Promise<MockResult>((resolve) => resolvers.push(resolve));
  });
  return resolvers;
}

function analyticsSwitch(): HTMLElement {
  const el = Array.from(container.querySelectorAll<HTMLElement>('[role="switch"]')).find((s) => {
    const id = s.getAttribute("aria-labelledby");
    return id ? document.getElementById(id)?.textContent === "Product analytics" : false;
  });
  if (!el) throw new Error("analytics switch not found");
  return el;
}

beforeEach(() => {
  localStorage.clear();
  settingsRepositoryMock.update.mockReset();
  settingsRepositoryMock.update.mockImplementation(async (patch) => {
    useSettingsStore.getState().update(patch as never);
    return OK;
  });
  settingsRepositoryMock.updateNotifications.mockReset();
  settingsRepositoryMock.updateNotifications.mockResolvedValue(OK);
  useSettingsStore.getState().reset();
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

describe("settings switch a11y", () => {
  it("associates label and description with the switch, and label forwards to it", () => {
    act(() => root.render(<Page />));
    const sw = analyticsSwitch();
    const describedBy = sw.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)?.textContent).toContain(
      "no analytics data is currently collected",
    );
    expect(sw.id).toBeTruthy();
    const label = container.querySelector(`label[for="${sw.id}"]`);
    expect(label?.textContent).toContain("Product analytics");
  });
});

describe("settings stale-save race", () => {
  it("late theme failure does not overwrite a newer successful theme", async () => {
    const resolvers = deferredQueue();
    act(() => root.render(<Page />));
    await act(async () => {
      container.querySelector<HTMLInputElement>('input[value="dark"]')!.click();
    });
    await act(async () => {
      container.querySelector<HTMLInputElement>('input[value="light"]')!.click();
    });
    resolvers[1](OK);
    resolvers[0](FAIL);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(useSettingsStore.getState().theme).toBe("light");
    expect(container.querySelector('[role="alert"]')?.textContent ?? "").not.toContain(
      "appearance choice",
    );
  });

  it("late consent failure does not overwrite a newer successful toggle", async () => {
    const resolvers = deferredQueue();
    act(() => root.render(<Page />));
    for (let i = 0; i < 3; i++) {
      await act(async () => {
        analyticsSwitch().click();
      });
    }
    expect(useSettingsStore.getState().analyticsOptIn).toBe(true);
    resolvers[2](OK);
    resolvers[0](FAIL);
    resolvers[1](FAIL);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(useSettingsStore.getState().analyticsOptIn).toBe(true);
  });
});

/**
 * W10-R1-F1 — the switch used to revert on a refused account write while the
 * pending consent queue kept the refused value, so a later flush recorded a
 * choice the screen had "rejected". The toggle is device-first now (like the
 * banner): the choice stands, and the notice says only the account copy is
 * pending and will be retried.
 */
describe("settings consent refusal is device-first", () => {
  function pendingNotice(): Element | null {
    return container.querySelector('[data-testid="consent-account-sync-pending"]');
  }

  it("keeps the switch on and says the account copy will be retried", async () => {
    settingsRepositoryMock.update.mockImplementation(async (patch) => {
      useSettingsStore.getState().update(patch as never);
      return FAIL;
    });
    act(() => root.render(<Page />));

    await act(async () => {
      analyticsSwitch().click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(useSettingsStore.getState().analyticsOptIn).toBe(true);
    expect(analyticsSwitch().getAttribute("data-state")).toBe("checked");
    const notice = pendingNotice();
    expect(notice).not.toBeNull();
    expect(notice?.textContent).toContain("Saved on this device");
    expect(notice?.textContent).toContain("retry");
    // It never claims the choice was recorded on the account.
    expect(notice?.textContent ?? "").not.toContain("recorded on your account as consent");
  });

  it("a stale refusal posts no notice over a newer successful toggle", async () => {
    const resolvers = deferredQueue();
    act(() => root.render(<Page />));
    for (let i = 0; i < 2; i++) {
      await act(async () => {
        analyticsSwitch().click();
      });
    }
    expect(useSettingsStore.getState().analyticsOptIn).toBe(false);
    resolvers[1](OK);
    resolvers[0](FAIL);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(useSettingsStore.getState().analyticsOptIn).toBe(false);
    expect(pendingNotice()).toBeNull();
  });
});
