/** @vitest-environment jsdom */
/**
 * Account deletion — in-flight guard and honest success copy.
 *
 * Pre-fix: `requestDelete` had no in-flight flag. A second confirm (the dialog
 * can be reopened) fired a second DELETE, and after the first succeeded the
 * second failure surfaced an error toast even though the account was gone.
 * The success toast also overclaimed ("Order history anonymized, all personal
 * data removed") — a client cannot observe the server's scrub.
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type MockResult = { success: boolean; data?: undefined; error?: { code: string; message: string } };

const settingsRepositoryMock = vi.hoisted(() => ({
  update: vi.fn(async () => ({ success: true, data: undefined })),
  updateNotifications: vi.fn(async () => ({ success: true, data: undefined })),
}));

const deletionMock = vi.hoisted(() => ({ requestAccountDeletion: vi.fn() }));

const authMock = vi.hoisted(() => ({
  logout: vi.fn(async () => {}),
  getState: () => ({ user: { id: "uid_delete" }, logout: authMock.logout }),
}));

const toastMock = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));

const pendingUnlinkMock = vi.hoisted(() => ({
  record: null as { uid: string } | null,
  clearPendingUnlink: vi.fn(async () => {}),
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
  profileRepository: deletionMock,
}));
vi.mock("@/features/auth/state/authStore", () => ({
  useAuthStore: { getState: authMock.getState },
}));
vi.mock("@/features/notifications/services/pendingUnlink", () => ({
  readPendingUnlink: () => pendingUnlinkMock.record,
  clearPendingUnlink: pendingUnlinkMock.clearPendingUnlink,
}));
vi.mock("sonner", () => ({ toast: toastMock }));
// The real Radix dialog needs a portal/focus stack; the behaviour under test is
// the confirm handler, so a minimal stand-in keeps the assertion direct.
vi.mock("@/shared/components/common/ConfirmDialog", () => ({
  ConfirmDialog: ({
    open,
    onConfirm,
  }: {
    open: boolean;
    onConfirm: () => void;
    confirmLabel?: string;
  }) =>
    open ? (
      <button type="button" data-testid="confirm-delete" onClick={onConfirm}>
        Delete account
      </button>
    ) : null,
}));

import { Route } from "./profile.settings";

const Page = (Route as unknown as { options: { component: React.ComponentType } }).options
  .component;
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  localStorage.clear();
  deletionMock.requestAccountDeletion.mockReset();
  authMock.logout.mockClear();
  toastMock.success.mockClear();
  toastMock.error.mockClear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  localStorage.clear();
});

function trigger(): HTMLButtonElement {
  const buttons = Array.from(container.querySelectorAll("button"));
  const button = buttons.find(
    (b) =>
      b.dataset.testid === undefined &&
      /^(Delete account|Deleting…)$/.test(b.textContent?.trim() ?? ""),
  );
  if (!button) {
    throw new Error(
      `delete trigger not found; buttons=${JSON.stringify(buttons.map((b) => b.textContent))}`,
    );
  }
  return button as HTMLButtonElement;
}

function confirmButton(): HTMLButtonElement | null {
  return container.querySelector<HTMLButtonElement>('[data-testid="confirm-delete"]');
}

describe("profile settings — account deletion", () => {
  it("sends ONE request for a double confirm and disables the trigger while in flight", async () => {
    let resolveDelete!: (value: MockResult) => void;
    deletionMock.requestAccountDeletion.mockImplementation(
      () => new Promise<MockResult>((resolve) => (resolveDelete = resolve)),
    );

    await act(async () => root.render(<Page />));
    await act(async () => trigger().click());
    const confirm = confirmButton();
    expect(confirm).toBeTruthy();

    // Two confirms in the same frame: the synchronous ref must absorb the second.
    await act(async () => {
      confirm!.click();
      confirm!.click();
    });
    await act(async () => {});

    expect(deletionMock.requestAccountDeletion).toHaveBeenCalledTimes(1);
    expect(trigger().disabled).toBe(true);
    expect(trigger().textContent).toMatch(/deleting/i);

    await act(async () => resolveDelete({ success: true, data: undefined }));
    await act(async () => {});

    expect(deletionMock.requestAccountDeletion).toHaveBeenCalledTimes(1);
    expect(authMock.logout).toHaveBeenCalledTimes(1);
    // Exactly one toast, and it claims only what the server confirmed.
    expect(toastMock.success).toHaveBeenCalledTimes(1);
    expect(toastMock.success).toHaveBeenCalledWith("Deletion confirmed by the server.");
    expect(toastMock.error).not.toHaveBeenCalled();
    expect(trigger().disabled).toBe(false);
  });

  it("erases the deleted account's pending device-token unlink record", async () => {
    // The record carries this account's uid AND a retry copy of its push token.
    // Erasing the account must erase both, or the binding outlives the account.
    pendingUnlinkMock.record = { uid: "uid_delete" };
    deletionMock.requestAccountDeletion.mockResolvedValue({ success: true, data: undefined });

    await act(async () => root.render(<Page />));
    await act(async () => trigger().click());
    await act(async () => confirmButton()!.click());
    await act(async () => {});
    await act(async () => {});

    expect(pendingUnlinkMock.clearPendingUnlink).toHaveBeenCalledTimes(1);
  });

  it("leaves another account's pending unlink record alone", async () => {
    pendingUnlinkMock.clearPendingUnlink.mockClear();
    pendingUnlinkMock.record = { uid: "uid_someone_else" };
    deletionMock.requestAccountDeletion.mockResolvedValue({ success: true, data: undefined });

    await act(async () => root.render(<Page />));
    await act(async () => trigger().click());
    await act(async () => confirmButton()!.click());
    await act(async () => {});
    await act(async () => {});

    expect(pendingUnlinkMock.clearPendingUnlink).not.toHaveBeenCalled();
  });
  it("surfaces a failure honestly and re-enables the trigger", async () => {
    deletionMock.requestAccountDeletion.mockResolvedValue({
      success: false,
      error: { code: "SERVER_ERROR", message: "internal: users/uid_delete" },
    });

    await act(async () => root.render(<Page />));
    await act(async () => trigger().click());
    await act(async () => confirmButton()!.click());
    await act(async () => {});

    expect(trigger().disabled).toBe(false);
    expect(container.textContent).toMatch(/Couldn't delete your account/i);
    // The raw server text never reaches the customer.
    expect(container.textContent).not.toContain("users/uid_delete");
    expect(toastMock.success).not.toHaveBeenCalled();
  });
});
