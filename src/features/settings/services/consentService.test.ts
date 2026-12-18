/**
 * W6-R5-F1 — consent sync must not report success for a 503.
 *
 * The live PETPOOJA_ONLY Functions profile answers every unregistered route with
 * 503 while the app is deployed. Treating 503 like "route not deployed yet"
 * returned `ok(undefined)`, so the settings toggle looked saved while no
 * `consent_events` document was written. Only a 404 is proven-not-deployed and
 * may be deferred; a 503 is a retryable failure.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  currentUser: { getIdToken: vi.fn(async () => "test-token") } as {
    getIdToken: () => Promise<string>;
  } | null,
}));

vi.mock("@/core/config/firebase", () => ({
  auth: {
    get currentUser() {
      return mocks.currentUser;
    },
  },
  getAppCheckToken: vi.fn(async () => null),
}));
vi.mock("@/core/config/env", () => ({
  appConfig: { integrations: { paymentsApiBaseUrl: "" } },
}));
vi.mock("@/core/config/functionsBase", () => ({
  functionsApiRoot: () => "https://api.test",
}));
vi.mock("@/core/network/fetchWithTimeout", () => ({
  fetchWithTimeout: mocks.fetch,
}));

import { CONSENT_NOTICE_VERSION, recordConsent } from "./consentService";

const response = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => (body === undefined ? "" : JSON.stringify(body)),
  json: async () => body,
});

beforeEach(() => {
  mocks.fetch.mockReset();
  mocks.currentUser = { getIdToken: vi.fn(async () => "test-token") };
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("consentService sync outcomes", () => {
  // W8-R1-F1: signed-out is a LOCAL success, not a synced one. The old
  // `ok(undefined)` made the banner clear its pending flag and the choice never
  // reached the account.
  it("reports a local-only success when no customer is signed in", async () => {
    mocks.currentUser = null;

    const res = await recordConsent("essential", true, "banner");

    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data).toEqual({ synced: false });
  });

  it("a 503 is a retryable failure, not a silent success", async () => {
    mocks.fetch.mockResolvedValue(
      response(503, { code: "PETPOOJA_ONLY", error: "This route isn't available." }),
    );

    const res = await recordConsent("analytics", true, "settings");

    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error.retryable).toBe(true);
    expect(res.error.code).toBe("PETPOOJA_ONLY");
  });

  it("a 404 is proven-not-deployed and reports local-only", async () => {
    mocks.fetch.mockResolvedValue(response(404, { code: "NOT_FOUND" }));

    const res = await recordConsent("essential", true, "banner");

    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data).toEqual({ synced: false });
  });

  it("a 200 with the confirmed consent succeeds and reports synced", async () => {
    mocks.fetch.mockResolvedValue(
      response(200, {
        consent: { purpose: "analytics", granted: true, noticeVersion: "1" },
      }),
    );

    const res = await recordConsent("analytics", true, "settings");

    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data).toEqual({ synced: true });
  });

  // W9-R1-F1: the queued decision must carry the notice the customer actually
  // saw, so a replay days later cannot be stamped with a newer notice.
  it("sends the notice version with the decision", async () => {
    mocks.fetch.mockResolvedValue(
      response(200, {
        consent: { purpose: "analytics", granted: true, noticeVersion: CONSENT_NOTICE_VERSION },
      }),
    );

    await recordConsent("analytics", true, "settings");

    const body = JSON.parse(String((mocks.fetch.mock.calls[0][1] as { body: string }).body));
    expect(body).toEqual({
      purpose: "analytics",
      granted: true,
      method: "settings",
      noticeVersion: CONSENT_NOTICE_VERSION,
    });
  });

  it("omits the field instead of inventing a version it cannot name", async () => {
    mocks.fetch.mockResolvedValue(
      response(200, { consent: { purpose: "analytics", granted: true, noticeVersion: "1" } }),
    );

    await recordConsent("analytics", true, "settings", null);

    const body = JSON.parse(String((mocks.fetch.mock.calls[0][1] as { body: string }).body));
    expect(body).not.toHaveProperty("noticeVersion");
    expect(body).toEqual({ purpose: "analytics", granted: true, method: "settings" });
  });

  it("a 200 that does not confirm the choice is a retryable failure", async () => {
    mocks.fetch.mockResolvedValue(response(200, { consent: { granted: false } }));

    const res = await recordConsent("analytics", true, "settings");

    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error.code).toBe("INVALID_CONSENT_RESPONSE");
    expect(res.error.retryable).toBe(true);
  });

  it("a 401 asks the customer to sign in again, without a retry", async () => {
    mocks.fetch.mockResolvedValue(response(401, { code: "UNAUTHORIZED" }));

    const res = await recordConsent("analytics", true, "settings");

    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error.code).toBe("UNAUTHORIZED");
    expect(res.error.retryable).toBe(false);
  });
});
