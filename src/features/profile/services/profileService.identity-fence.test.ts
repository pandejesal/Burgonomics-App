/**
 * Split-identity fence (customer audit, High).
 *
 * Firebase Auth is shared across tabs: another tab signing in as B changes
 * `auth.currentUser` here while `useAuthStore` (the uid every local scope keys
 * on) still says A. Comparing only the store let a profile edit land on B's
 * `users/{uid}` document and let "Delete account" remove B's account while A
 * looked at their own screen.
 */
import { describe, expect, it, vi, beforeAll, beforeEach } from "vitest";

const mocks = vi.hoisted(() => {
  const authState: { currentUser: { uid: string; getIdToken: () => Promise<string> } | null } = {
    currentUser: null,
  };
  return {
    authState,
    setDoc: vi.fn(async () => undefined),
    fetch: vi.fn(async () => ({ ok: true, text: async () => "" })),
  };
});

vi.mock("@/core/config/firebase", () => ({
  db: { __fake: true },
  auth: mocks.authState,
  getAppCheckToken: async () => null,
}));
vi.mock("firebase/firestore", () => ({
  doc: () => ({ __ref: true }),
  setDoc: mocks.setDoc,
}));

import { profileService } from "./profileService";
import { useAuthStore } from "@/features/auth/state/authStore";

beforeAll(() => {
  vi.stubGlobal("fetch", mocks.fetch);
});

beforeEach(() => {
  mocks.authState.currentUser = null;
  useAuthStore.setState({ user: null, isBootstrapped: true });
});

function armSplitIdentity() {
  // This tab's scoped account is A; the SDK was switched to B by another tab.
  useAuthStore.setState({ user: { id: "user_a", phone: "+919876543210" }, isBootstrapped: true });
  mocks.authState.currentUser = { uid: "user_b", getIdToken: async () => "token_b" };
}

describe("profileService identity fence", () => {
  it("refuses a profile edit when the SDK account differs from the scoped account", async () => {
    armSplitIdentity();
    const res = await profileService.update({ fullName: "Asha" });
    expect(res.success).toBe(false);
    if (!res.success) expect(res.error.code).toBe("AUTH_CHANGED");
    expect(mocks.setDoc).not.toHaveBeenCalled();
  });

  it("refuses DELETE ACCOUNT when the SDK account differs - it would delete the other account", async () => {
    armSplitIdentity();
    const res = await profileService.requestDeleteAccount();
    expect(res.success).toBe(false);
    if (!res.success) expect(res.error.code).toBe("AUTH_CHANGED");
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("still writes when both identities agree", async () => {
    useAuthStore.setState({ user: { id: "user_a", phone: "+919876543210" }, isBootstrapped: true });
    mocks.authState.currentUser = { uid: "user_a", getIdToken: async () => "token_a" };
    const res = await profileService.update({ fullName: "Asha" });
    expect(res.success).toBe(true);
    expect(mocks.setDoc).toHaveBeenCalledTimes(1);
  });
});
