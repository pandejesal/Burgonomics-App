/**
 * Support feedback must fail closed on an unconfigured build.
 *
 * `liveFunctionsBase()` used to fall back to the literal production project id,
 * so a build that set no environment variable posted real feedback — and real
 * tickets — to the owner's production project. It now resolves through
 * `defaultFunctionsBase()`, which throws `FunctionsBaseNotConfiguredError`; the
 * caller must report a NON-retryable configuration failure with no request.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const env = import.meta.env as Record<string, string | undefined>;
const BASE_VARS = [
  "VITE_PETPOOJA_PROXY_URL",
  "VITE_FUNCTIONS_API_URL",
  "VITE_FIREBASE_PROJECT_ID",
] as const;
const savedEnv: Record<string, string | undefined> = {};

vi.mock("@/core/config/firebase", () => ({
  auth: { currentUser: null },
  db: { __fake: true },
  getAppCheckToken: async () => null,
}));

import { supportService } from "./supportService";

const fetchMock = vi.fn();

beforeEach(() => {
  for (const key of BASE_VARS) {
    savedEnv[key] = env[key];
    delete env[key];
  }
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  for (const key of BASE_VARS) env[key] = savedEnv[key];
  vi.unstubAllGlobals();
});

describe("supportService on a build with no Functions base", () => {
  it("rejects submitFeedback with a non-retryable config code and no request", async () => {
    const res = await supportService.submitFeedback({ rating: 5, comment: "Great food" });

    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error.code).toBe("SUPPORT_NOT_CONFIGURED");
    expect(res.error.retryable).toBe(false);
    expect(res.error.message.length).toBeGreaterThan(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects submitTicketToLiveBackend with the same config code and no request", async () => {
    const res = await supportService.submitTicketToLiveBackend({
      customerName: "Test Customer",
      branchId: "branch_1",
      category: "general_inquiry",
      subject: "Unconfigured build",
      description: "Feedback route check",
    });

    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error.code).toBe("SUPPORT_NOT_CONFIGURED");
    expect(res.error.retryable).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
