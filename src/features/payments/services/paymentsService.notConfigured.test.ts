/** @vitest-environment jsdom */
/**
 * An unconfigured build must fail closed in the payment transport.
 *
 * `getPaymentBaseUrl()` used to end with a baked-in production URL, so a build
 * that set no environment variable sent real `createPaymentOrder` calls to the
 * owner's production project. It now resolves through `defaultPaymentsBase()`,
 * which throws `FunctionsBaseNotConfiguredError`; the service must turn that
 * into a NON-retryable configuration failure with no transport call at all.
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

import { paymentsService } from "./paymentsService";

const fetchMock = vi.fn();

const VALID_INPUT = {
  amount: 199,
  currency: "INR" as const,
  receipt: "rcpt_unconfigured",
  storeId: "store_1",
  fulfillment: "takeaway",
  orderType: "takeaway" as const,
  orderId: "ord_internal_unconfigured",
};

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

describe("paymentsService on a build with no Functions base", () => {
  it("rejects createOrder with a non-retryable config code and no request", async () => {
    const res = await paymentsService.createOrder(VALID_INPUT);

    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error.code).toBe("PAYMENTS_NOT_CONFIGURED");
    expect(res.error.retryable).toBe(false);
    expect(res.error.message.length).toBeGreaterThan(0);
    // A guessed production origin must never be dialled.
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reports verify with the same config code instead of a retryable gateway error", async () => {
    const res = await paymentsService.verify({
      orderId: "order_rzp_unconfigured",
      paymentId: "pay_unconfigured",
      signature: "sig_unconfigured",
      method: "upi",
    });

    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error.code).toBe("PAYMENTS_NOT_CONFIGURED");
    expect(res.error.retryable).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
