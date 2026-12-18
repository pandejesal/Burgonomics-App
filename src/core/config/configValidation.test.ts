/**
 * Regression tests: blank/invalid env values must not leak into config.
 *
 * - `VITE_APP_ENV` was cast unchecked, so a typo ("prod") made
 *   `BASE_BY_ENV[ENV_NAME]` undefined — a runtime-undefined `api.baseUrl`
 *   despite its `string` type — and silently disabled env-keyed gates.
 * - Numeric env vars went through bare `Number(...)`: "abc" → NaN, "" → 0.
 * - `defaultFunctionsBase()` treated whitespace-only env vars as truthy
 *   (returning them as a garbage base instead of falling through/failing
 *   closed), stripped only ONE trailing slash, and interpolated an
 *   unvalidated project id into the functions host.
 */
import { afterEach, describe, expect, it } from "vitest";
import { appConfig, normalizeAppEnvironment, parseBoundedIntEnv } from "./env";
import {
  FUNCTIONS_BASE_ENV_VARS,
  FunctionsBaseNotConfiguredError,
  defaultFunctionsBase,
  defaultPaymentsBase,
  functionsApiRoot,
} from "./functionsBase";

describe("normalizeAppEnvironment", () => {
  it("accepts the allowlisted values (trimmed, case-insensitive)", () => {
    expect(normalizeAppEnvironment("development")).toBe("development");
    expect(normalizeAppEnvironment(" staging ")).toBe("staging");
    expect(normalizeAppEnvironment("Production")).toBe("production");
  });

  it("falls back to development for invalid/blank/missing values", () => {
    for (const raw of ["prod", "qa", "", "   ", undefined, null]) {
      expect(normalizeAppEnvironment(raw), String(raw)).toBe("development");
    }
  });

  it("keeps appConfig.api.baseUrl a non-empty string with finite numerics", () => {
    expect(typeof appConfig.api.baseUrl).toBe("string");
    expect(appConfig.api.baseUrl.length).toBeGreaterThan(0);
    expect(Number.isFinite(appConfig.api.timeoutMs)).toBe(true);
    expect(appConfig.api.timeoutMs).toBeGreaterThan(0);
    expect(Number.isFinite(appConfig.api.retry.attempts)).toBe(true);
    expect(Number.isFinite(appConfig.api.retry.backoffMs)).toBe(true);
  });
});

describe("parseBoundedIntEnv", () => {
  it("parses valid integers and floors fractions", () => {
    expect(parseBoundedIntEnv("2500", 15000, 1)).toBe(2500);
    expect(parseBoundedIntEnv("12.9", 2, 0)).toBe(12);
  });

  it("falls back for blank, non-numeric, or below-min values (never NaN)", () => {
    expect(parseBoundedIntEnv(undefined, 15000, 1)).toBe(15000);
    expect(parseBoundedIntEnv("", 15000, 1)).toBe(15000);
    expect(parseBoundedIntEnv("   ", 15000, 1)).toBe(15000);
    expect(parseBoundedIntEnv("abc", 15000, 1)).toBe(15000);
    expect(parseBoundedIntEnv("0", 15000, 1)).toBe(15000);
    expect(parseBoundedIntEnv("-5", 2, 0)).toBe(2);
  });

  it("preserves an explicit 0 when min allows it (retries off)", () => {
    expect(parseBoundedIntEnv("0", 2, 0)).toBe(0);
  });
});

const env = import.meta.env as Record<string, string | undefined>;
const savedEnv: Record<string, string | undefined> = {};
for (const key of FUNCTIONS_BASE_ENV_VARS) savedEnv[key] = env[key];

function unsetBaseEnv(): void {
  for (const key of FUNCTIONS_BASE_ENV_VARS) delete env[key];
}

afterEach(() => {
  for (const key of FUNCTIONS_BASE_ENV_VARS) env[key] = savedEnv[key];
});

describe("defaultFunctionsBase env validation", () => {
  it("treats whitespace-only values as unset and falls through", () => {
    unsetBaseEnv();
    env.VITE_PETPOOJA_PROXY_URL = "   ";
    env.VITE_FUNCTIONS_API_URL = "  https://functions.test/api///  ";
    expect(defaultFunctionsBase()).toBe("https://functions.test/api");
  });

  it("fails closed when every source is blank/whitespace", () => {
    unsetBaseEnv();
    env.VITE_PETPOOJA_PROXY_URL = "   ";
    env.VITE_FUNCTIONS_API_URL = "";
    env.VITE_FIREBASE_PROJECT_ID = "  ";
    expect(() => defaultFunctionsBase()).toThrow(FunctionsBaseNotConfiguredError);
  });

  it("fails closed on a non-absolute or non-http(s) configured URL", () => {
    unsetBaseEnv();
    env.VITE_FUNCTIONS_API_URL = "not a url";
    expect(() => defaultFunctionsBase()).toThrow(FunctionsBaseNotConfiguredError);

    unsetBaseEnv();
    env.VITE_PETPOOJA_PROXY_URL = "ftp://functions.test/api";
    expect(() => defaultFunctionsBase()).toThrow(FunctionsBaseNotConfiguredError);
  });

  it("names VITE_PETPOOJA_PROXY_URL when the proxy base is invalid (W13-R1-F03)", () => {
    unsetBaseEnv();
    env.VITE_PETPOOJA_PROXY_URL = "ftp://functions.test/api";
    const failure = (() => {
      try {
        return defaultFunctionsBase();
      } catch (err) {
        return err;
      }
    })();
    expect(failure).toBeInstanceOf(FunctionsBaseNotConfiguredError);
    expect((failure as FunctionsBaseNotConfiguredError).variable).toBe("VITE_PETPOOJA_PROXY_URL");
    expect((failure as Error).message).toContain("VITE_PETPOOJA_PROXY_URL");
  });

  it("trims the project id and rejects ids with path/host characters", () => {
    unsetBaseEnv();
    env.VITE_FIREBASE_PROJECT_ID = "  demo-project  ";
    expect(defaultFunctionsBase()).toBe("https://asia-south1-demo-project.cloudfunctions.net/api");

    unsetBaseEnv();
    env.VITE_FIREBASE_PROJECT_ID = "bad/id";
    expect(() => defaultFunctionsBase()).toThrow(FunctionsBaseNotConfiguredError);
  });

  it("defaultPaymentsBase appends exactly one /payments segment", () => {
    unsetBaseEnv();
    env.VITE_FUNCTIONS_API_URL = "https://functions.test/api//";
    expect(defaultPaymentsBase()).toBe("https://functions.test/api/payments");
  });

  it('functionsApiRoot("/payments") falls back to the canonical base, not ""', () => {
    unsetBaseEnv();
    env.VITE_FUNCTIONS_API_URL = "https://functions.test/api";
    expect(functionsApiRoot("/payments")).toBe("https://functions.test/api");
    expect(functionsApiRoot("https://functions.test/api/payments/")).toBe(
      "https://functions.test/api",
    );
  });
});
