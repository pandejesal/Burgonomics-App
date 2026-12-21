import { describe, expect, it } from "vitest";
import { assertReleaseConfig } from "../scripts/release-config";
const valid = {
  VITE_APP_ENV: "production",
  VITE_FIREBASE_PROJECT_ID: "burgonomics-prod",
  VITE_RAZORPAY_KEY_ID: "rzp_live_abcdef123456",
  VITE_API_BASE_URL: "https://api.burgonomics.com",
  VITE_PAYMENTS_API_BASE_URL: "https://api.burgonomics.com/payments",
};
describe("release configuration", () => {
  it.each(["", "rzp_test_abcdef123456", "rzp_live_..."])(
    "production rejects missing/test/placeholder key %s",
    (key) => {
      expect(() =>
        assertReleaseConfig("production", { ...valid, VITE_RAZORPAY_KEY_ID: key }),
      ).toThrow(/VITE_RAZORPAY_KEY_ID/);
    },
  );
  it("accepts production live inputs", () =>
    expect(() => assertReleaseConfig("production", valid)).not.toThrow());
  it.each([undefined, "", "   "])("production refuses a blank project id (%s)", (projectId) => {
    expect(() =>
      assertReleaseConfig("production", { ...valid, VITE_FIREBASE_PROJECT_ID: projectId }),
    ).toThrow(/VITE_FIREBASE_PROJECT_ID[\s\S]*unset/);
  });
  it("production refuses the staging project id", () => {
    expect(() =>
      assertReleaseConfig("production", {
        ...valid,
        VITE_FIREBASE_PROJECT_ID: "burgonomics-7faa8",
      }),
    ).toThrow(/VITE_FIREBASE_PROJECT_ID[\s\S]*staging/);
  });
  it("staging still accepts test keys", () =>
    expect(() =>
      assertReleaseConfig("staging", { VITE_RAZORPAY_KEY_ID: "rzp_test_abcdef123456" }),
    ).not.toThrow());
  it("staging rejects live keys", () =>
    expect(() => assertReleaseConfig("staging", valid)).toThrow(/LIVE/));
  it("staging refuses the production Firebase project id", () => {
    expect(() =>
      assertReleaseConfig("staging", {
        VITE_FIREBASE_PROJECT_ID: "burgonomics-prod",
        VITE_RAZORPAY_KEY_ID: "rzp_test_abcdef123456",
      }),
    ).toThrow(/Staging[\s\S]*production/);
  });
  it("staging still accepts the staging or an unset project id", () => {
    for (const projectId of [undefined, "", "burgonomics-7faa8"]) {
      expect(() =>
        assertReleaseConfig("staging", {
          VITE_FIREBASE_PROJECT_ID: projectId,
          VITE_RAZORPAY_KEY_ID: "rzp_test_abcdef123456",
        }),
      ).not.toThrow();
    }
  });
  it("production refuses fixture API", () =>
    expect(() =>
      assertReleaseConfig("production", {
        ...valid,
        VITE_API_BASE_URL: "https://api.burgonomics.example",
      }),
    ).toThrow(/HTTPS/));
});
