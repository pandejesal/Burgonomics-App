import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fetchWithTimeout,
  parseRetryAfterMs,
  MAX_RETRY_AFTER_MS,
} from "./fetchWithTimeout";

/**
 * The shared timeout helper behind every migrated raw-fetch service:
 * timeout + caller cancellation must cover the BODY read, not just headers,
 * and the buffered response must keep the status/headers/json surface the
 * services already consume.
 */

const fetchMock = vi.fn();

function abortError(): Error {
  const err = new Error("The operation was aborted");
  err.name = "AbortError";
  return err;
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("fetchWithTimeout", () => {
  it("buffers the body and preserves status/headers/json for callers", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true }), {
        status: 201,
        headers: { "content-type": "application/json", "Retry-After": "3" },
      }),
    );
    const promise = fetchWithTimeout("https://api.test/x", { method: "POST" });
    const res = await promise;
    expect(res.status).toBe(201);
    expect(res.ok).toBe(true);
    expect(res.headers.get("Retry-After")).toBe("3");
    await expect(res.json()).resolves.toEqual({ ok: true });
    await expect(res.text()).resolves.toBe(JSON.stringify({ ok: true }));
    expect(fetchMock.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
  });

  it("supports json-only fake responses (existing service test doubles)", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ id: "m1" }),
    });
    const res = await fetchWithTimeout("https://api.test/y");
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ id: "m1" });
  });

  it("aborts a fetch that never resolves once the timeout elapses", async () => {
    fetchMock.mockImplementationOnce(
      (_url: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(abortError()), { once: true });
        }),
    );
    const promise = fetchWithTimeout("https://api.test/slow", {}, { timeoutMs: 1000 });
    const outcome = promise.then(
      () => "resolved",
      (err: Error) => err.name,
    );
    await vi.advanceTimersByTimeAsync(999);
    await vi.advanceTimersByTimeAsync(1);
    await expect(outcome).resolves.toBe("AbortError");
  });

  it("aborts a stalled response BODY, not just the headers", async () => {
    fetchMock.mockImplementationOnce(
      (_url: unknown, init?: RequestInit) =>
        Promise.resolve({
          ok: true,
          status: 200,
          headers: { get: () => null },
          text: () =>
            new Promise<string>((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () => reject(abortError()), {
                once: true,
              });
            }),
        }),
    );
    const promise = fetchWithTimeout("https://api.test/stall", {}, { timeoutMs: 500 });
    const outcome = promise.then(
      () => "resolved",
      (err: Error) => err.name,
    );
    await vi.advanceTimersByTimeAsync(500);
    await expect(outcome).resolves.toBe("AbortError");
  });

  it("forwards a caller cancellation signal", async () => {
    fetchMock.mockImplementationOnce(
      (_url: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(abortError()), { once: true });
        }),
    );
    const caller = new AbortController();
    const promise = fetchWithTimeout(
      "https://api.test/cancel",
      {},
      { signal: caller.signal, timeoutMs: 60_000 },
    );
    const outcome = promise.then(
      () => "resolved",
      (err: Error) => err.name,
    );
    caller.abort();
    await expect(outcome).resolves.toBe("AbortError");
  });
});

describe("parseRetryAfterMs", () => {
  it("parses delta-seconds and caps absurd values", () => {
    expect(parseRetryAfterMs("2")).toBe(2000);
    expect(parseRetryAfterMs("999")).toBe(MAX_RETRY_AFTER_MS);
    expect(parseRetryAfterMs("0")).toBeNull();
    expect(parseRetryAfterMs("-5")).toBeNull();
    expect(parseRetryAfterMs("garbage")).toBeNull();
    expect(parseRetryAfterMs(null)).toBeNull();
    expect(parseRetryAfterMs(undefined)).toBeNull();
    expect(parseRetryAfterMs("")).toBeNull();
  });

  it("parses an HTTP-date relative to now", () => {
    const now = Date.parse("Wed, 16 Dec 2026 12:00:00 GMT");
    expect(parseRetryAfterMs(new Date(now + 4000).toUTCString(), { now })).toBe(4000);
    expect(parseRetryAfterMs(new Date(now - 1000).toUTCString(), { now })).toBeNull();
  });
});
