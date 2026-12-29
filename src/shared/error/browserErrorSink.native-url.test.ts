/** @vitest-environment jsdom */
/**
 * P-67 native beacon URL — relative `/api/error-report` inside a Capacitor
 * WebView resolves against `https://localhost` (or `capacitor://localhost`),
 * which is not the backend. Web on Hosting keeps the relative path (Hosting
 * rewrite `/api/error-report` → function `api` preserves the original path);
 * native resolves an absolute URL from `functionsApiRoot(...)` + `/api/error-report`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appConfig } from "@/core/config/env";
import { FUNCTIONS_BASE_ENV_VARS } from "@/core/config/functionsBase";
import {
  ERROR_REPORT_BEACON_PATH,
  reportErrorToSink,
  resolveErrorReportBeaconUrl,
} from "./browserErrorSink";

const env = import.meta.env as Record<string, string | undefined>;
const SAVED_ENV_KEYS = [...FUNCTIONS_BASE_ENV_VARS, "VITE_PAYMENTS_API_BASE_URL"] as const;
const savedEnv: Record<string, string | undefined> = {};
for (const key of SAVED_ENV_KEYS) savedEnv[key] = env[key];

const savedPaymentsBaseUrl = appConfig.integrations.paymentsApiBaseUrl;
const savedCapacitor = (window as unknown as { Capacitor?: unknown }).Capacitor;
const originalSendBeacon = window.navigator.sendBeacon;

function setFunctionsEnv(baseUrl: string | undefined, paymentsBaseUrl = ""): void {
  for (const key of SAVED_ENV_KEYS) delete env[key];
  appConfig.integrations.paymentsApiBaseUrl = paymentsBaseUrl;
  if (baseUrl !== undefined) env.VITE_FUNCTIONS_API_URL = baseUrl;
}

function mockBeacon(impl?: (url: string, body: string) => boolean) {
  const calls: Array<[string, string]> = [];
  Object.defineProperty(window.navigator, "sendBeacon", {
    value: vi.fn((url: string, body: string) => {
      calls.push([url, body]);
      return impl ? impl(url, body) : true;
    }),
    configurable: true,
    writable: true,
  });
  return calls;
}

beforeEach(() => {
  setFunctionsEnv("https://asia-south1-demo-project.cloudfunctions.net/api");
});

afterEach(() => {
  for (const key of SAVED_ENV_KEYS) {
    if (savedEnv[key] === undefined) delete env[key];
    else env[key] = savedEnv[key];
  }
  appConfig.integrations.paymentsApiBaseUrl = savedPaymentsBaseUrl;
  if (savedCapacitor === undefined) {
    delete (window as unknown as { Capacitor?: unknown }).Capacitor;
  } else {
    (window as unknown as { Capacitor?: unknown }).Capacitor = savedCapacitor;
  }
  Object.defineProperty(window.navigator, "sendBeacon", {
    value: originalSendBeacon,
    configurable: true,
    writable: true,
  });
  vi.restoreAllMocks();
});

describe("resolveErrorReportBeaconUrl", () => {
  it("keeps relative /api/error-report on https://burgonomics.web.app (Hosting rewrite)", () => {
    const url = resolveErrorReportBeaconUrl({
      protocol: "https:",
      hostname: "burgonomics.web.app",
      native: false,
    });
    expect(url).toBe("/api/error-report");
    expect(url).toBe(ERROR_REPORT_BEACON_PATH);
  });

  it("uses ${functionsApiRoot}/api/error-report on capacitor://localhost and reaches Express /api/error-report", () => {
    const url = resolveErrorReportBeaconUrl({
      protocol: "capacitor:",
      hostname: "localhost",
      native: true,
    });
    expect(url).toBe("https://asia-south1-demo-project.cloudfunctions.net/api/api/error-report");
    expect(new URL(url!).pathname.endsWith("/api/error-report")).toBe(true);
    // Simulate GFE stripping the Cloud Function name segment (`/api`) on a
    // direct cloudfunctions.net request: Express must see `/api/error-report`.
    const expressPath = new URL(url!).pathname.replace(/^\/api(?=\/)/, "");
    expect(expressPath).toBe("/api/error-report");
  });

  it("uses ${functionsApiRoot}/api/error-report on https://localhost origin", () => {
    const url = resolveErrorReportBeaconUrl({
      protocol: "https:",
      hostname: "localhost",
      native: false,
    });
    expect(url).toBe("https://asia-south1-demo-project.cloudfunctions.net/api/api/error-report");
  });

  it("uses absolute functions URL when Capacitor native platform flag is true even on a https origin", () => {
    (window as unknown as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
    };
    const url = resolveErrorReportBeaconUrl({
      protocol: "https:",
      hostname: "localhost",
    });
    expect(url).toBe("https://asia-south1-demo-project.cloudfunctions.net/api/api/error-report");
  });

  it("normalizes trailing slashes and strips legacy /payments suffix from configured bases", () => {
    setFunctionsEnv("https://functions.test/api///");
    expect(
      resolveErrorReportBeaconUrl({ protocol: "https:", hostname: "localhost", native: true }),
    ).toBe("https://functions.test/api/api/error-report");

    setFunctionsEnv(undefined, "https://gateway.test/api/payments/");
    // functionsApiRoot strips `/payments` (and tolerates dev-loopback http or
    // https gateway hosts); appending the mount path lands on Express route.
    expect(
      resolveErrorReportBeaconUrl({ protocol: "https:", hostname: "localhost", native: true }),
    ).toBe("https://gateway.test/api/api/error-report");
  });

  it("returns null (never throws) when no Functions base is configured on native", () => {
    setFunctionsEnv(undefined);
    env.VITE_PAYMENTS_API_BASE_URL = "";
    appConfig.integrations.paymentsApiBaseUrl = "";
    const url = resolveErrorReportBeaconUrl({
      protocol: "https:",
      hostname: "localhost",
      native: true,
    });
    expect(url).toBeNull();
  });
});

describe("reportErrorToSink native beacon emission", () => {
  it("beacons the absolute functions URL instead of relative /api/error-report on localhost WebView", () => {
    expect(window.location.hostname).toBe("localhost");
    const calls = mockBeacon();
    reportErrorToSink(new Error("not-found users/u1"), "/orders/ord_12345");
    expect(calls).toHaveLength(1);
    const [url, body] = calls[0];
    expect(url).toBe("https://asia-south1-demo-project.cloudfunctions.net/api/api/error-report");
    expect(new URL(url).pathname.endsWith("/api/error-report")).toBe(true);
    expect(body).not.toContain("ord_12345");
  });

  it("skips the beacon silently without throwing when native Functions base is unconfigured", () => {
    setFunctionsEnv(undefined);
    appConfig.integrations.paymentsApiBaseUrl = "";
    const calls = mockBeacon();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    expect(() => reportErrorToSink(new Error("boom"), "/checkout")).not.toThrow();
    expect(calls).toHaveLength(0);
    expect(warnSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("never throws out of reportErrorToSink even when sendBeacon throws", () => {
    mockBeacon(() => {
      throw new Error("beacon blocked");
    });
    expect(() => reportErrorToSink(new Error("boom"), "/checkout")).not.toThrow();
  });
});
