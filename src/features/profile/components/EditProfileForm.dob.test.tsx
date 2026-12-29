/** @vitest-environment jsdom */
/**
 * P-74 write-once DOB UI:
 *  - already-set DOB renders read-only and never goes through Firestore update
 *  - unset DOB is submitted via POST /auth/dateOfBirth (not setDoc) and refreshes profile
 *  - server errors (400 / 409) are surfaced honestly and block partial profile save
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UserProfile } from "@/features/profile/models";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => {
  const currentUser = {
    uid: "user_1",
    getIdToken: vi.fn(async () => "id-token-1"),
  };
  return {
    profileUpdate: vi.fn<
      (
        patch: { dateOfBirth?: string } & Record<string, unknown>,
      ) => Promise<{ success: boolean; data: object }>
    >(async () => ({ success: true, data: {} })),
    profileRefresh: vi.fn(async () => ({ success: true, data: null })),
    currentUser,
    getAppCheckToken: vi.fn(async () => "appcheck-token-1"),
    fetchMock: vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(),
  };
});

vi.mock("@/features/profile/repositories/ProfileRepository", () => ({
  profileRepository: {
    update: mocks.profileUpdate,
    refresh: mocks.profileRefresh,
  },
}));

vi.mock("@/core/config/firebase", () => ({
  auth: { currentUser: mocks.currentUser },
  getAppCheckToken: mocks.getAppCheckToken,
}));

vi.mock("@/core/config/env", () => ({
  appConfig: {
    integrations: { paymentsApiBaseUrl: "https://api.burgonomics.test/api" },
  },
}));

vi.mock("@/features/auth/utils/identityFence", () => ({
  identityMismatch: () => false,
  IDENTITY_CHANGED_MESSAGE: "Session changed.",
}));

import { EditProfileForm } from "./EditProfileForm";

function makeProfile(overrides: Partial<UserProfile> = {}): UserProfile {
  return {
    id: "user_1",
    phone: "9876543210",
    fullName: "Asha Rao",
    email: "asha@example.com",
    ...overrides,
  } as UserProfile;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

let host: HTMLDivElement | null = null;
let root: Root | null = null;

beforeEach(() => {
  vi.stubGlobal("fetch", mocks.fetchMock);
  mocks.fetchMock.mockReset();
  mocks.profileUpdate.mockClear();
  mocks.profileRefresh.mockClear();
  mocks.getAppCheckToken.mockClear();
  mocks.currentUser.getIdToken.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

async function renderForm(profile: UserProfile, onSaved = vi.fn()) {
  await act(async () => {
    root?.render(<EditProfileForm profile={profile} onCancel={() => {}} onSaved={onSaved} />);
  });
  return { onSaved };
}

function dobInput(): HTMLInputElement {
  return host!.querySelector('input[type="date"]') as HTMLInputElement;
}

async function submitForm() {
  const button = [...host!.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === "Save changes",
  ) as HTMLButtonElement;
  await act(async () => {
    button.click();
  });
}

describe("EditProfileForm write-once DOB (P-74)", () => {
  it("shows an already-set DOB read-only and omits it from the Firestore profile update", async () => {
    const { onSaved } = await renderForm(makeProfile({ dateOfBirth: "1995-04-12" }));

    expect(dobInput().readOnly).toBe(true);
    expect(dobInput().value).toBe("1995-04-12");
    expect(host!.textContent).toContain("Your date of birth can't be changed once it's set.");

    await submitForm();

    expect(mocks.fetchMock).not.toHaveBeenCalled();
    expect(mocks.profileUpdate).toHaveBeenCalledTimes(1);
    expect(mocks.profileUpdate.mock.calls[0]?.[0]).toMatchObject({ dateOfBirth: undefined });
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it("submits an unset DOB through POST /auth/dateOfBirth with auth + App Check, refreshes profile, and never sends DOB to Firestore", async () => {
    mocks.fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { success: true, dateOfBirth: "1998-07-15" }),
    );
    const { onSaved } = await renderForm(makeProfile({ dateOfBirth: undefined }));

    expect(dobInput().readOnly).toBe(false);
    await act(async () => {
      setInputValue(dobInput(), "1998-07-15");
    });
    await submitForm();

    expect(mocks.fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = mocks.fetchMock.mock.calls[0] ?? [];
    expect(url).toBe("https://api.burgonomics.test/api/auth/dateOfBirth");
    expect(init?.method).toBe("POST");
    const headers = init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer id-token-1");
    expect(headers["X-Firebase-AppCheck"]).toBe("appcheck-token-1");
    expect(JSON.parse(String(init?.body))).toEqual({ dateOfBirth: "1998-07-15" });

    expect(mocks.profileRefresh).toHaveBeenCalledTimes(1);
    expect(mocks.profileUpdate).toHaveBeenCalledTimes(1);
    expect(mocks.profileUpdate.mock.calls[0]?.[0]?.dateOfBirth).toBeUndefined();
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it("shows server validation errors honestly and skips the Firestore profile update", async () => {
    mocks.fetchMock.mockResolvedValueOnce(
      jsonResponse(400, {
        error: "Date of birth must be for someone between 13 and 120 years old.",
        code: "INVALID_DATE_OF_BIRTH",
      }),
    );
    const { onSaved } = await renderForm(makeProfile({ dateOfBirth: undefined }));

    await act(async () => {
      setInputValue(dobInput(), "2024-01-01");
    });
    await submitForm();

    expect(host!.querySelector('[role="alert"]')?.textContent).toBe(
      "Date of birth must be for someone between 13 and 120 years old.",
    );
    expect(mocks.profileUpdate).not.toHaveBeenCalled();
    expect(mocks.profileRefresh).not.toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("handles 409 DOB_ALREADY_SET honestly, refreshes profile, and locks the field so a retry never re-POSTs DOB", async () => {
    mocks.fetchMock.mockResolvedValueOnce(
      jsonResponse(409, {
        error: "Your date of birth is already set and can't be changed.",
        code: "DOB_ALREADY_SET",
      }),
    );
    const { onSaved } = await renderForm(makeProfile({ dateOfBirth: undefined }));

    await act(async () => {
      setInputValue(dobInput(), "1990-06-20");
    });
    await submitForm();

    expect(host!.querySelector('[role="alert"]')?.textContent).toBe(
      "Your date of birth is already set and can't be changed.",
    );
    expect(dobInput().readOnly).toBe(true);
    expect(mocks.profileRefresh).toHaveBeenCalledTimes(1);
    expect(mocks.profileUpdate).not.toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();

    // A retry now locks the DOB read-only and saves only the other fields.
    await submitForm();
    expect(mocks.fetchMock).toHaveBeenCalledTimes(1);
    expect(mocks.profileUpdate).toHaveBeenCalledTimes(1);
    expect(mocks.profileUpdate.mock.calls[0]?.[0]?.dateOfBirth).toBeUndefined();
  });

  it("leaves an empty optional DOB untouched and still saves other profile fields", async () => {
    const { onSaved } = await renderForm(makeProfile({ dateOfBirth: undefined }));
    await submitForm();

    expect(mocks.fetchMock).not.toHaveBeenCalled();
    expect(mocks.profileUpdate).toHaveBeenCalledTimes(1);
    expect(mocks.profileUpdate.mock.calls[0]?.[0]?.dateOfBirth).toBeUndefined();
    expect(onSaved).toHaveBeenCalledTimes(1);
  });
});
