import { beforeEach, describe, expect, it, vi } from "vitest";
import { ok, type ApiResult } from "@/core/network/http";
import type { ProfileInput, UserProfile } from "@/features/profile/models";

const mocks = vi.hoisted(() => ({ update: vi.fn() }));

vi.mock("@/features/profile/services/profileService", () => ({
  profileService: { update: mocks.update },
}));

import { ProfileRepository } from "./ProfileRepository";
import { useProfileStore } from "@/features/profile/state/profileStore";

const profileA: UserProfile = { id: "user-a", fullName: "Asha", phone: "9000000001" };
const profileB: UserProfile = { id: "user-b", fullName: "Bhanu", phone: "9000000002" };

function deferredUpdate() {
  let resolveUpdate!: (res: ApiResult<ProfileInput>) => void;
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  mocks.update.mockImplementation(
    () =>
      new Promise<ApiResult<ProfileInput>>((resolve) => {
        resolveUpdate = resolve;
        markStarted();
      }),
  );
  return {
    started,
    resolve: (res: ApiResult<ProfileInput>) => resolveUpdate(res),
  };
}

const repository = new ProfileRepository();

beforeEach(() => {
  mocks.update.mockReset();
  useProfileStore.getState().clear();
});

describe("ProfileRepository.update identity fence", () => {
  it("does not apply A's patch to B when the account switches during the write", async () => {
    useProfileStore.setState({ profile: profileA });
    const deferred = deferredUpdate();

    const pending = repository.update({ fullName: "Patched A" });
    await deferred.started;
    useProfileStore.setState({ profile: profileB });
    deferred.resolve(ok({ fullName: "Patched A" }));
    const res = await pending;

    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error.code).toBe("NO_PROFILE");
    expect(useProfileStore.getState().profile).toEqual(profileB);
  });

  it("fails NO_PROFILE instead of ok(null) when signed out during the write", async () => {
    useProfileStore.setState({ profile: profileA });
    const deferred = deferredUpdate();

    const pending = repository.update({ fullName: "Patched A" });
    await deferred.started;
    useProfileStore.getState().clear();
    deferred.resolve(ok({ fullName: "Patched A" }));
    const res = await pending;

    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error.code).toBe("NO_PROFILE");
    expect(useProfileStore.getState().profile).toBeNull();
  });

  it("fails NO_PROFILE without calling the service when no profile is loaded", async () => {
    const res = await repository.update({ fullName: "Patched A" });

    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error.code).toBe("NO_PROFILE");
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it("applies the patch and returns the profile when the account is unchanged", async () => {
    useProfileStore.setState({ profile: profileA });
    mocks.update.mockResolvedValue(ok({ fullName: "Patched A" }));

    const res = await repository.update({ fullName: "Patched A" });

    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data).toEqual({ ...profileA, fullName: "Patched A" });
    expect(useProfileStore.getState().profile).toEqual(res.data);
  });
});
