import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpClient, MAX_RETRY_AFTER_MS } from "./httpClient";

/**
 * Retry-After handling: a 429/503 carrying the header must wait the capped
 * server-directed delay instead of the plain exponential backoff, a capped
 * header must not park the caller, and a bare 503 keeps its existing
 * non-retryable maintenance mapping.
 */

const BASE = "https://api.test";

function client(attempts = 3) {
  return new HttpClient({ baseUrl: BASE, timeoutMs: 5000, retry: { attempts, backoffMs: 0 } });
}

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("HttpClient Retry-After", () => {
  it("waits the Retry-After delay before retrying a 429", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(429, { code: "RATE_LIMITED" }, { "Retry-After": "2" }))
      .mockResolvedValueOnce(jsonResponse(200, { ok: true }));

    const promise = client().get("/orders");
    void promise.catch(() => undefined);

    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const res = await promise;
    expect(res.data).toEqual({ ok: true });
  });

  it("caps an absurd Retry-After instead of waiting it out", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(429, { code: "RATE_LIMITED" }, { "Retry-After": "999" }))
      .mockResolvedValueOnce(jsonResponse(200, { ok: true }));

    const promise = client().get("/orders");
    void promise.catch(() => undefined);

    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(MAX_RETRY_AFTER_MS - 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await expect(promise).resolves.toMatchObject({ status: 200 });
  });

  it("retries a 503 only when it carries Retry-After, waiting that long", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(503, { code: "MAINTENANCE" }, { "Retry-After": "1" }))
      .mockResolvedValueOnce(jsonResponse(200, { ok: true }));

    const promise = client().get("/orders");
    void promise.catch(() => undefined);

    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await expect(promise).resolves.toMatchObject({ status: 200 });
  });

  it("does not retry a bare 503 (maintenance window, no directed delay)", async () => {
    fetchMock.mockResolvedValue(jsonResponse(503, { code: "MAINTENANCE" }));

    const promise = client().get("/orders");
    const outcome = promise.then(
      () => "resolved",
      (err: Error) => err,
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const err = await outcome;
    expect(err).toBeInstanceOf(Error);
    expect((err as { status?: number }).status).toBe(503);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
