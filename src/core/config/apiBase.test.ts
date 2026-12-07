/**
 * Release-build API base guard (review lane 5, finding 1; round 2: staging
 * warn-only).
 *
 * Production releases pointing at a blank, non-https or `.example` fixture
 * API host fail closed at boot. Explicit `--mode staging` builds only warn
 * so a staging dist can boot degraded. The verdict is pure so every build
 * mode is exercisable without booting a bundle; the wiring assertions pin
 * the boot throw/warn (env.ts) and the before-first-request throw/warn
 * (HttpClient) so neither can silently regress.
 */
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { apiBaseUrlVerdict, appConfig, isLiveApiBaseUrl } from "./env";

const here = dirname(fileURLToPath(import.meta.url));

describe("apiBaseUrlVerdict", () => {
  it("lets dev/test builds through whatever the base is", () => {
    for (const baseUrl of [
      "",
      "https://api.burgonomics.example",
      "http://localhost:3000",
      "not a url",
    ]) {
      expect(apiBaseUrlVerdict(baseUrl, { productionGate: false }).level).toBe("ok");
    }
  });

  it("refuses a blank base in a production build", () => {
    const verdict = apiBaseUrlVerdict("   ", { productionGate: true });
    expect(verdict.level).toBe("error");
    expect(verdict.message).toMatch(/no API base URL/);
    expect(verdict.message).toMatch(/VITE_API_BASE_URL/);
  });

  it("refuses an invalid URL in a production build", () => {
    const verdict = apiBaseUrlVerdict("not a url", { productionGate: true });
    expect(verdict.level).toBe("error");
    expect(verdict.message).toMatch(/not a valid absolute URL/);
  });

  it("refuses every `.example` fixture host in a production build", () => {
    for (const baseUrl of [
      "https://api.burgonomics.example",
      "https://api.dev.burgonomics.example/v1",
      "https://example.com",
    ]) {
      const verdict = apiBaseUrlVerdict(baseUrl, { productionGate: true });
      expect(verdict.level, baseUrl).toBe("error");
      expect(verdict.message, baseUrl).toMatch(/fixture/);
    }
  });

  it("refuses non-https in a production build", () => {
    const verdict = apiBaseUrlVerdict("http://api.burgonomics.com", { productionGate: true });
    expect(verdict.level).toBe("error");
    expect(verdict.message).toMatch(/must use https/);
  });

  it("accepts a live https backend in a production build", () => {
    expect(apiBaseUrlVerdict("https://api.burgonomics.com/v1", { productionGate: true })).toEqual({
      level: "ok",
    });
  });

  it("staging `.example` base warns (no throw) with a staging message", () => {
    const verdict = apiBaseUrlVerdict("https://api.staging.burgonomics.example", {
      staging: true,
      productionGate: true,
    });
    expect(verdict.level).toBe("warn");
    expect(verdict.message).toMatch(/\[burgonomics\] Staging build has no live API base/);
    expect(() => {
      if (verdict.level === "error") throw new Error(verdict.message);
    }).not.toThrow();
  });

  it("staging blank / non-https / invalid bases warn, never error", () => {
    for (const baseUrl of ["   ", "http://api.burgonomics.com", "not a url"]) {
      const verdict = apiBaseUrlVerdict(baseUrl, { staging: true, productionGate: true });
      expect(verdict.level, baseUrl).toBe("warn");
      expect(verdict.message, baseUrl).toMatch(
        /\[burgonomics\] Staging build has no live API base/,
      );
    }
  });

  it("staging accepts a real https backend", () => {
    expect(
      apiBaseUrlVerdict("https://api.burgonomics.com/v1", {
        staging: true,
        productionGate: true,
      }),
    ).toEqual({ level: "ok" });
  });

  it("production `.example` base errors (fail closed)", () => {
    const verdict = apiBaseUrlVerdict("https://api.burgonomics.example", {
      staging: false,
      productionGate: true,
    });
    expect(verdict.level).toBe("error");
    expect(verdict.message).toMatch(/FATAL/);
    expect(() => {
      if (verdict.level === "error") throw new Error(verdict.message);
    }).toThrow();
  });

  it("isLiveApiBaseUrl reflects the configured base (no hidden override)", () => {
    // Whatever the test bundle configures (setup pins localhost), the live
    // check must agree with the fixture rule — never a hardcoded answer.
    const host = new URL(appConfig.api.baseUrl).hostname.toLowerCase();
    const expected = host !== "" && host !== "example.com" && !host.endsWith(".example");
    expect(isLiveApiBaseUrl()).toBe(expected);
  });
});

describe("api base fail-closed wiring", () => {
  it("env.ts throws at boot when the production verdict is an error", () => {
    const src = readFileSync(resolve(here, "env.ts"), "utf8");
    expect(src).toContain("apiBaseUrlVerdict(appConfig.api.baseUrl");
    expect(src).toContain("throw new Error(apiBaseVerdict.message)");
  });

  it("env.ts warns (no throw) for a staging verdict", () => {
    const src = readFileSync(resolve(here, "env.ts"), "utf8");
    expect(src).toContain("staging: IS_STAGING_BUILD");
    expect(src).toContain("console.warn(apiBaseVerdict.message)");
  });

  it("HttpClient refuses a bad base before the first request", () => {
    const src = readFileSync(resolve(here, "../network/httpClient.ts"), "utf8");
    expect(src).toContain("apiBaseUrlVerdict(baseUrl");
    expect(src).toContain("throw new Error(apiVerdict.message)");
    expect(src).toContain("console.warn(apiVerdict.message)");
  });
});
