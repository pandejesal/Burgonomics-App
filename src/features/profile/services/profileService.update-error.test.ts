/**
 * Profile write failures must not leak raw Firestore text to the customer.
 *
 * `profileService.update` used to return `Failed to update profile in database:
 * <error.message>` inside the ApiResult, so document paths and rules internals
 * could surface in the UI. The raw error is telemetry (console) only.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/core/config/firebase", () => ({
  db: { __fake: true },
  auth: { currentUser: { uid: "uid_profile_error", getIdToken: async () => "token" } },
}));
vi.mock("firebase/firestore", () => ({
  doc: () => ({ __ref: true }),
  setDoc: async () => {
    throw new Error(
      "PERMISSION_DENIED: projects/x/databases/(default)/documents/users/uid_profile_error",
    );
  },
}));

import { profileService } from "./profileService";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("profileService.update failure copy", () => {
  it("returns a fixed message and keeps the raw Firestore text in the console", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await profileService.update({ fullName: "Asha" });

    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error.code).toBe("SERVER_ERROR");
    expect(res.error.message).toBe("We couldn't save your profile. Please try again.");
    expect(res.error.message).not.toContain("PERMISSION_DENIED");
    expect(res.error.message).not.toContain("users/uid_profile_error");
    // Telemetry still receives the real cause.
    expect(consoleError).toHaveBeenCalled();
  });
});
