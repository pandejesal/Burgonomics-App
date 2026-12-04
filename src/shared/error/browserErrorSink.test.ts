/** @vitest-environment jsdom */
/**
 * PII lane — the browser error beacon carries codes and templates, never
 * raw messages or routes.
 *
 * Pre-fix (`src/routes/__root.tsx`): the sink beaconed
 * `{ type, message, route }` with the RAW `Error.message` (Firestore paths,
 * order ids, fetch URLs) and the RAW `window.location.pathname`, and the
 * failure fallback ran `console.error(..., error)` with the raw error.
 *
 * Post-fix contract:
 * - payload has `code` (curated classifier code) + templated `route`, no
 *   `message` field at all;
 * - a beacon failure never touches `console.error` with raw data (the
 *   allowlisted logger is the only fallback);
 * - `__root.tsx` no longer owns a beacon or a `console.*` fallback — the
 *   shared sink module does.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { attachBrowserErrorSink, buildBrowserErrorPayload } from "./browserErrorSink";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT_ROUTE = join(HERE, "..", "..", "routes", "__root.tsx");

let detach: (() => void) | null = null;
let consoleErrorCalls: unknown[][] = [];
let errorSpy: ReturnType<typeof vi.spyOn> | null = null;

function interceptBeacon(impl?: () => boolean): { calls: Array<[string, string]> } {
  const calls: Array<[string, string]> = [];
  Object.defineProperty(window.navigator, "sendBeacon", {
    value: vi.fn((url: string, body: string) => {
      const outcome = impl ? impl() : true;
      calls.push([url, body]);
      return outcome;
    }),
    configurable: true,
    writable: true,
  });
  return { calls };
}

afterEach(() => {
  detach?.();
  detach = null;
  errorSpy?.mockRestore();
  errorSpy = null;
  consoleErrorCalls = [];
  vi.restoreAllMocks();
});

describe("browser error beacon redaction", () => {
  it("builds a payload with a curated code and a templated route", () => {
    const payload = buildBrowserErrorPayload(
      new Error("not-found users/u1"),
      "/orders/ord_abc123/users/u1",
    );

    expect(payload.type).toBe("browser_error");
    expect(payload.code).toMatch(/^[A-Z0-9_]+$/);
    expect(payload.route).toBe("/orders/:id/users/:id");
    const serialised = JSON.stringify(payload);
    expect(serialised).not.toContain("u1");
    expect(serialised).not.toContain("ord_");
    expect(serialised).not.toContain("users/u1");
    expect(serialised).not.toContain("not-found users");
  });

  it("window.error beacons redacted data and never console.errors raw data", () => {
    const { calls } = interceptBeacon();
    errorSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      consoleErrorCalls.push(args);
    });
    window.history.replaceState(null, "", "/orders/ord_abc123");
    detach = attachBrowserErrorSink();

    window.dispatchEvent(
      new ErrorEvent("error", {
        error: new Error("not-found users/u1"),
        message: "not-found users/u1",
      }),
    );

    expect(calls).toHaveLength(1);
    const [, body] = calls[0];
    expect(body).not.toContain("u1");
    expect(body).not.toContain("ord_");
    expect(body).not.toContain("users/");
    expect(body).not.toContain("not-found");
    expect(JSON.parse(body)).toMatchObject({
      type: "browser_error",
      route: "/orders/:id",
    });
    const rawLeaks = consoleErrorCalls.filter((args) =>
      args.some(
        (arg) =>
          (typeof arg === "string" && /u1|ord_|not-found|error-sink/.test(arg)) ||
          arg instanceof Error,
      ),
    );
    expect(rawLeaks).toEqual([]);
  });

  it("a throwing beacon falls back without a raw console.error", () => {
    const { calls } = interceptBeacon(() => {
      throw new Error("beacon blocked");
    });
    errorSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      consoleErrorCalls.push(args);
    });
    detach = attachBrowserErrorSink();

    window.dispatchEvent(
      new ErrorEvent("error", {
        error: new Error("not-found users/u1"),
        message: "not-found users/u1",
      }),
    );

    expect(calls).toHaveLength(0);
    // The allowlisted logger may still emit its sanitised line, but no raw
    // error object or raw text may reach console.error.
    const rawLeaks = consoleErrorCalls.filter((args) =>
      args.some(
        (arg) =>
          (typeof arg === "string" && /u1|ord_|not-found|error-sink/.test(arg)) ||
          arg instanceof Error,
      ),
    );
    expect(rawLeaks).toEqual([]);
  });

  it("the root route owns no beacon and no console fallback", () => {
    const source = readFileSync(ROOT_ROUTE, "utf8");
    expect(source).not.toContain("sendBeacon");
    expect(source).not.toContain("console.error");
  });
});
