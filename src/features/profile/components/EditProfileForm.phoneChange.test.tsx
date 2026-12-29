/** @vitest-environment jsdom */
/**
 * Entry-point wiring for customer phone change in EditProfileForm:
 * - "Change" button next to read-only phone opens PhoneChangeModal
 * - onSuccess updates displayed phone immediately and keeps auth/profile stores in sync
 * - profile Save path is untouched and never writes `phone` to Firestore
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UserProfile } from "@/features/profile/models";
import { useAuthStore } from "@/features/auth/state/authStore";
import { useProfileStore } from "@/features/profile/state/profileStore";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  toastSuccess: vi.fn(),
  profileUpdate: vi.fn(async () => ({ success: true, data: {} })),
  profileRefresh: vi.fn(async () => ({ success: true, data: null })),
}));

vi.mock("sonner", () => ({
  toast: { success: mocks.toastSuccess, error: vi.fn() },
}));
vi.mock("@/features/profile/repositories/ProfileRepository", () => ({
  profileRepository: {
    update: mocks.profileUpdate,
    refresh: mocks.profileRefresh,
  },
}));
vi.mock("@/features/auth/state/authStore", async () => {
  const { create } = await import("zustand");
  return {
    useAuthStore: create(() => ({ user: { id: "user_1", phone: "+919800000001" } })),
  };
});
vi.mock("@/features/profile/components/PhoneChangeModal", () => ({
  PhoneChangeModal: (props: {
    isOpen: boolean;
    currentPhone?: string | null;
    onClose: () => void;
    onSuccess: (phone: string) => void;
  }) =>
    props.isOpen ? (
      <div data-testid="mock-phone-modal" data-current-phone={props.currentPhone}>
        <button type="button" onClick={() => props.onSuccess("+919876543210")}>
          Finish mock phone OTP
        </button>
      </div>
    ) : null,
}));

import { EditProfileForm } from "./EditProfileForm";

function makeProfile(): UserProfile {
  return {
    id: "user_1",
    phone: "9800000001",
    fullName: "Asha Rao",
    email: "asha@example.com",
  } as UserProfile;
}

let host: HTMLDivElement | null = null;
let root: Root | null = null;

beforeEach(() => {
  mocks.toastSuccess.mockClear();
  mocks.profileUpdate.mockClear();
  useAuthStore.setState({ user: { id: "user_1", phone: "+919800000001" } });
  useProfileStore.setState({ profile: makeProfile() });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.unstubAllEnvs();
});

describe("EditProfileForm phone change entry point", () => {
  it("opens PhoneChangeModal from Change and updates displayed phone + stores on success", async () => {
    const profile = makeProfile();
    await act(async () => {
      root?.render(<EditProfileForm profile={profile} onCancel={() => {}} onSaved={() => {}} />);
    });

    const phoneInput = [...host!.querySelectorAll("input")].find(
      (i) => i.getAttribute("readonly") !== null,
    ) as HTMLInputElement;
    expect(phoneInput.readOnly).toBe(true);
    expect(phoneInput.value).toBe("+91 9800000001");

    const changeButton = [...host!.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Change",
    ) as HTMLButtonElement;
    expect(changeButton).toBeTruthy();

    await act(async () => {
      changeButton.click();
    });
    const modalStub = host!.querySelector('[data-testid="mock-phone-modal"]') as HTMLElement;
    expect(modalStub).not.toBeNull();
    expect(modalStub.dataset.currentPhone).toBe("9800000001");

    const finish = [...modalStub.querySelectorAll("button")][0] as HTMLButtonElement;
    await act(async () => {
      finish.click();
    });
    await act(async () => {
      await vi.waitFor(() => {
        expect(useAuthStore.getState().user?.phone).toBe("+919876543210");
      });
    });

    expect(phoneInput.value).toBe("+91 9876543210");
    expect(mocks.toastSuccess).toHaveBeenCalledWith("Mobile number updated");
    expect(useProfileStore.getState().profile?.phone).toBe("+919876543210");
    expect(useAuthStore.getState().user?.phone).toBe("+919876543210");
    // Phone change never goes through the Firestore profile update patch.
    expect(mocks.profileUpdate).not.toHaveBeenCalled();
  });
});
