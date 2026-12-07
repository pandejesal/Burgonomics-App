/**
 * Release-build API base guard (review lane 5, finding 1).
 *
 * A production release pointing at a blank, non-https or `.example` fixture
 * API host can only render empty states — it fails closed at boot instead.
 * The verdict is pure so every build mode is exercisable without booting a
 * bundle; the wiring assertions below pin the boot throw (env.ts) and the
 * before-first-request throw (HttpClient) so neither can silently regress.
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
    expect(
      apiBaseUrlVerdict("https://api.burgonomics.com/v1", { productionGate: true }),
    ).toEqual({ level: "ok" });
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

  it("HttpClient refuses a bad base before the first request", () => {
    const src = readFileSync(resolve(here, "../network/httpClient.ts"), "utf8");
    expect(src).toContain("apiBaseUrlVerdict(baseUrl");
    expect(src).toContain("throw new Error(apiVerdict.message)");
  });
});
