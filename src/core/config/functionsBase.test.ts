/**
 * The Cloud Functions base must fail closed.
 *
 * `defaultFunctionsBase()` used to fall back to the baked-in staging project
 * id (`burgonomics-7faa8`) whenever no environment variable was set, so a
 * local build quietly talked to the shared staging backend (and any similar
 * literal would have pointed at production). A missing base is a
 * configuration fault: it throws, naming the variable, and no request is made
 * to a guessed project.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FUNCTIONS_BASE_ENV_VARS,
  FunctionsBaseNotConfiguredError,
  defaultFunctionsBase,
  functionsApiRoot,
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
    expect(defaultFunctionsBase()).toBe("https://asia-south1-demo-project.cloudfunctions.net/api");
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

describe("cleartext transport is limited to the dev emulator (W12-R1-F4)", () => {
  it("refuses a remote http Functions base", () => {
    unsetBaseEnv();
    env.VITE_FUNCTIONS_API_URL = "http://functions.example.com/api";
    expect(() => defaultFunctionsBase()).toThrow(FunctionsBaseNotConfiguredError);

    unsetBaseEnv();
    env.VITE_PETPOOJA_PROXY_URL = "http://203.0.113.5:8080";
    expect(() => defaultFunctionsBase()).toThrow(FunctionsBaseNotConfiguredError);
  });

  it("keeps https bases unchanged (trailing slashes stripped)", () => {
    unsetBaseEnv();
    env.VITE_FUNCTIONS_API_URL = "https://functions.example.com/api/";
    expect(defaultFunctionsBase()).toBe("https://functions.example.com/api");
  });

  it("allows the emulator over http on localhost and 10.0.2.2 in dev", () => {
    unsetBaseEnv();
    env.VITE_FUNCTIONS_API_URL = "http://localhost:5001/demo/us-central1/api";
    expect(defaultFunctionsBase()).toBe("http://localhost:5001/demo/us-central1/api");

    unsetBaseEnv();
    env.VITE_FUNCTIONS_API_URL = "http://10.0.2.2:5001/demo/us-central1/api/";
    expect(defaultFunctionsBase()).toBe("http://10.0.2.2:5001/demo/us-central1/api");
  });

  it("applies the same rule to the legacy VITE_PAYMENTS_API_BASE_URL", () => {
    expect(() => functionsApiRoot("http://payments.example.com/api/payments")).toThrow(
      FunctionsBaseNotConfiguredError,
    );
    expect(functionsApiRoot("http://localhost:5001/api/payments")).toBe(
      "http://localhost:5001/api",
    );
    expect(functionsApiRoot("https://payments.example.com/api/payments/")).toBe(
      "https://payments.example.com/api",
    );
  });

  it("rejects protocol-relative and backslash relative paths (W13-R1-F01)", () => {
    // `//evil.example` is protocol-relative and `/\evil.example` is normalized
    // to it by URL parsers: both would carry the bearer token off-origin if
    // the relative-path allowlist only checked `startsWith("/")`.
    expect(() => functionsApiRoot("//evil.example/api/payments")).toThrow(
      FunctionsBaseNotConfiguredError,
    );
    expect(() => functionsApiRoot("/\\evil.example/api/payments")).toThrow(
      FunctionsBaseNotConfiguredError,
    );

    // A single-slash relative path keeps working exactly as before.
    expect(functionsApiRoot("/api/payments")).toBe("/api");
    unsetBaseEnv();
    env.VITE_FUNCTIONS_API_URL = "https://functions.test/api";
    expect(functionsApiRoot("/payments")).toBe("https://functions.test/api");
  });

  it("rejects tab/LF/CR forms the URL parser would strip into protocol-relative paths (W14-R1-F02)", () => {
    // The URL parser removes ASCII tab/newline/carriage return BEFORE parsing,
    // so `/\t/evil.example` is really `//evil.example` and would carry the
    // bearer token off-origin. Each whitespace form must fail closed.
    for (const value of [
      "/\t/evil.example/api/payments",
      "/\n/evil.example/api/payments",
      "/\r/evil.example/api/payments",
      "/\t\r\n/evil.example/api/payments",
      "/ evil.example/api/payments",
    ]) {
      expect(() => functionsApiRoot(value), JSON.stringify(value)).toThrow(
        FunctionsBaseNotConfiguredError,
      );
    }

    // Normal relative paths are unchanged: the trailing /payments segment is
    // still stripped, and a bare "/payments" still falls back to the base.
    expect(functionsApiRoot("/api/payments")).toBe("/api");
    expect(functionsApiRoot("/api/payments/")).toBe("/api");
    unsetBaseEnv();
    env.VITE_FUNCTIONS_API_URL = "https://functions.test/api";
    expect(functionsApiRoot("/payments")).toBe("https://functions.test/api");
  });
});
