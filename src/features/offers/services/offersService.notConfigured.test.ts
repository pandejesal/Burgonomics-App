/** @vitest-environment jsdom */
/**
 * Offers and coupon quotes must fail closed on an unconfigured build.
 *
 * `apiBase()` used to end with the literal production API root, so a build that
 * set no environment variable read the live coupon catalogue and quoted live
 * coupons from the owner's production project. It now resolves through
 * `functionsApiRoot()`, which throws `FunctionsBaseNotConfiguredError`; the
 * caller must report a NON-retryable configuration failure with no request.
 *
 * The suite's own `.env` points `VITE_PAYMENTS_API_BASE_URL` at a live base, so
 * `appConfig` (evaluated once at import) is emptied here to model the build that
 * configured nothing; the Functions-base variables are cleared as well.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const env = import.meta.env as Record<string, string | undefined>;
const BASE_VARS = [
  "VITE_PETPOOJA_PROXY_URL",
  "VITE_FUNCTIONS_API_URL",
  "VITE_FIREBASE_PROJECT_ID",
] as const;
const savedEnv: Record<string, string | undefined> = {};

vi.mock("@/core/config/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/core/config/env")>();
  return {
    ...actual,
    appConfig: {
      ...actual.appConfig,
      integrations: { ...actual.appConfig.integrations, paymentsApiBaseUrl: "" },
    },
  };
});

import { offersService } from "./offersService";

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

describe("offersService on a build with no Functions base", () => {
  it("rejects list with a non-retryable config code and no request", async () => {
    const res = await offersService.list();

    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error.code).toBe("OFFERS_NOT_CONFIGURED");
    expect(res.error.retryable).toBe(false);
    expect(res.error.message.length).toBeGreaterThan(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects quote with a non-retryable config code and no request", async () => {
    const res = await offersService.quote({
      code: "WELCOME50",
      lines: [{ productId: "prod_1", quantity: 1 }],
    });

    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error.code).toBe("COUPON_CHECK_NOT_CONFIGURED");
    expect(res.error.retryable).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
