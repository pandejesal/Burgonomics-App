/**
 * The Cloud Functions base must fail closed.
 *
 * `defaultFunctionsBase()` used to fall back to the baked-in owner project id
 * (`burgonomics-7faa8`) whenever no environment variable was set, so a local or
 * staging build quietly talked to the production backend. A missing base is a
 * configuration fault: it throws, naming the variable, and no request is made
 * to a guessed project.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FUNCTIONS_BASE_ENV_VARS,
  FunctionsBaseNotConfiguredError,
  defaultFunctionsBase,
} from "./functionsBase";
import {
  checkoutFeesUrl,
  requestCheckoutFees,
} from "@/features/checkout/services/deliveryQuoteService";
import type { CheckoutFeesContext } from "@/features/checkout/state/checkoutFeesTypes";

const env = import.meta.env as Record<string, string | undefined>;
const savedEnv: Record<string, string | undefined> = {};
for (const key of FUNCTIONS_BASE_ENV_VARS) savedEnv[key] = env[key];

function unsetBaseEnv(): void {
  for (const key of FUNCTIONS_BASE_ENV_VARS) delete env[key];
}

afterEach(() => {
  for (const key of FUNCTIONS_BASE_ENV_VARS) env[key] = savedEnv[key];
  vi.restoreAllMocks();
});

describe("defaultFunctionsBase fail-closed configuration", () => {
  it("throws naming VITE_FUNCTIONS_API_URL when no base is configured", () => {
    unsetBaseEnv();

    expect(() => defaultFunctionsBase()).toThrow(/VITE_FUNCTIONS_API_URL/);
    expect(() => defaultFunctionsBase()).toThrow(FunctionsBaseNotConfiguredError);

    // The stale production project must never be offered as a fallback.
    const failure = (() => {
      try {
        return defaultFunctionsBase();
      } catch (err) {
        return err;
      }
    })();
    expect(failure).toBeInstanceOf(FunctionsBaseNotConfiguredError);
    expect((failure as Error).message).not.toContain("burgonomics-7faa8");
  });

  it("resolves an explicitly configured base and still uses an explicit project id", () => {
    unsetBaseEnv();
    env.VITE_FUNCTIONS_API_URL = "https://functions.test/api/";
    expect(defaultFunctionsBase()).toBe("https://functions.test/api");

    unsetBaseEnv();
    env.VITE_FIREBASE_PROJECT_ID = "demo-project";
    expect(defaultFunctionsBase()).toBe(
      "https://asia-south1-demo-project.cloudfunctions.net/api",
    );
  });

  it("refuses to build a fee URL from an unconfigured build", () => {
    unsetBaseEnv();
    expect(() => checkoutFeesUrl()).toThrow(/VITE_FUNCTIONS_API_URL/);
  });

  it("returns a non-retryable config error and makes no request when unconfigured", async () => {
    unsetBaseEnv();
    const post = vi.fn(async (..._args: unknown[]) => ({ data: {} }));

    let emittedUrl: string | null = null;
    const ctx: CheckoutFeesContext = {
      storeId: "store_1",
      branchId: null,
      orderType: "takeaway",
      dropLat: null,
      dropLng: null,
      cartSubtotalPaise: 19900,
    };
    const result = await requestCheckoutFees(ctx, {
      transport: {
        post: (url, body, init) => {
          emittedUrl = url;
          return post(body, init);
        },
      },
      idToken: async () => null,
      appCheckToken: async () => null,
    });

    expect(post).not.toHaveBeenCalled();
    expect(emittedUrl).toBeNull();
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.code).toBe("CHECKOUT_FEES_NOT_CONFIGURED");
    expect(result.error.retryable).toBe(false);
    // No request, and no payload, may reference the old baked-in project.
    expect(JSON.stringify(result)).not.toContain("burgonomics-7faa8");
  });
});
