import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const firebase = vi.hoisted(() => ({
  getIdToken: vi.fn(async (_force?: boolean) => "secret-token"),
}));
vi.mock("@/core/config/firebase", () => ({
  auth: { currentUser: { getIdToken: firebase.getIdToken } },
}));
vi.mock("@/core/config/functionsBase", () => ({
  FUNCTIONS_BASE_ENV_VARS: ["VITE_FUNCTIONS_API_URL"],
  FunctionsBaseNotConfiguredError: class extends Error {},
  defaultFunctionsBase: () => "https://fn.test/api",
  defaultPaymentsBase: () => "https://fn.test/api/payments",
  functionsApiRoot: () => "https://fn.test/api",
}));

import { HttpClient, httpClient, mapTransportError } from "@/core/network/httpClient";
import { setupHttpAuth } from "@/core/network/authSetup";
import {
  AuthenticationError,
  NotFoundError,
  OfflineError,
  ServerError,
  TimeoutError,
} from "@/core/errors";

const BASE = "https://api.test";

function client(attempts = 1, timeoutMs = 5000) {
  return new HttpClient({
    baseUrl: BASE,
    timeoutMs,
    retry: { attempts, backoffMs: 0 },
  });
}

function abortError(): Error {
  const err = new Error("The operation was aborted");
  err.name = "AbortError";
  return err;
}

function jsonResponse(status: number, body: unknown, contentType = "application/json") {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": contentType },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("HttpClient error-interceptor recovery outcome", () => {
  it("surfaces the recovery attempt's 500 instead of masking it behind the original 401", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(401, { code: "UNAUTHENTICATED" }));
    vi.stubGlobal("fetch", fetchMock);

    const c = client(1);
    c.useError(async () => {
      throw Object.assign(new Error("HTTP 500"), { status: 500 });
    });

    const err = await c.get("/orders").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ServerError);
    expect((err as ServerError).status).toBe(500);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not retry when a recovery interceptor replaces a transient TypeError with a definite 404 (W13-R1-F02)", async () => {
    // The ORIGINAL error (TypeError) is transient, but the recovery outcome is
    // a definite 404: retrying would ignore the interceptor's answer.
    const fetchMock = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    vi.stubGlobal("fetch", fetchMock);

    const c = client(3);
    c.useError(async () => {
      throw Object.assign(new Error("HTTP 404"), { status: 404 });
    });

    const err = await c.get("/orders").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotFoundError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("HttpClient caller cancellation vs timeout", () => {
  it("does not retry a caller-aborted request and surfaces the AbortError", async () => {
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      if (init?.signal?.aborted) throw abortError();
      return jsonResponse(200, { ok: true });
    });
    vi.stubGlobal("fetch", fetchMock);

    const controller = new AbortController();
    controller.abort();

    await expect(client(3).get("/orders", { signal: controller.signal })).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("still maps a client-side timeout to a retryable TimeoutError", async () => {
    const fetchMock = vi.fn(
      (_url: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(abortError()), { once: true });
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const err = await client(2, 5)
      .get("/orders")
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TimeoutError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("rejects with AbortError when the caller aborts mid-body instead of resolving null data", async () => {
    let started!: () => void;
    const bodyStarted = new Promise<void>((resolve) => (started = resolve));
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => ({
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/json" }),
      json: () =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(abortError()), { once: true });
          started();
        }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    const controller = new AbortController();
    const pending = client(3).get("/orders", { signal: controller.signal });
    await bodyStarted;
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("maps a timeout during the response-body read to a retryable TimeoutError", async () => {
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => ({
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/json" }),
      json: () =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(abortError()), { once: true });
        }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    const err = await client(2, 5)
      .get("/orders")
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TimeoutError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("removes the caller abort listener after the request settles", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse(200, { ok: true })),
    );
    const listeners = new Set<unknown>();
    const add = vi.fn((type: string, fn: unknown) => {
      if (type === "abort") listeners.add(fn);
    });
    const remove = vi.fn((type: string, fn: unknown) => {
      if (type === "abort") listeners.delete(fn);
    });
    const signal = {
      aborted: false,
      addEventListener: add,
      removeEventListener: remove,
    } as unknown as AbortSignal;

    await client(1).get("/orders", { signal });

    expect(add).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(remove.mock.calls[0]?.[1]).toBe(add.mock.calls[0]?.[1]);
    expect(listeners.size).toBe(0);
  });
});

describe("mapTransportError precedence", () => {
  it("maps a status-bearing error by status even when navigator.onLine is false", () => {
    vi.stubGlobal("navigator", { onLine: false });
    try {
      expect(
        mapTransportError(Object.assign(new Error("HTTP 404"), { status: 404 })),
      ).toBeInstanceOf(NotFoundError);
      expect(mapTransportError(new TypeError("Failed to fetch"))).toBeInstanceOf(OfflineError);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("maps 408 to TimeoutError", () => {
    expect(mapTransportError(Object.assign(new Error("HTTP 408"), { status: 408 }))).toBeInstanceOf(
      TimeoutError,
    );
  });
});

describe("HttpClient transient statuses", () => {
  it("retries a 408 and surfaces TimeoutError", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(408, { code: "TIMEOUT" }));
    vi.stubGlobal("fetch", fetchMock);

    const err = await client(2)
      .get("/orders")
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TimeoutError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("retries a 429 rate-limit response", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(429, { code: "RATE_LIMITED" }));
    vi.stubGlobal("fetch", fetchMock);

    const err = await client(2)
      .get("/orders")
      .catch((e: unknown) => e);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((err as { status?: number }).status).toBe(429);
  });
});

describe("HttpClient structured JSON media types", () => {
  it("parses an application/problem+json error body so its code survives mapping", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(409, { code: "STORE_NOT_LINKED" }, "application/problem+json"),
    );
    vi.stubGlobal("fetch", fetchMock);

    const err = await client(1)
      .get("/checkout/fees")
      .catch((e: unknown) => e);
    expect((err as { status?: number }).status).toBe(409);
    expect((err as { code?: string }).code).toBe("STORE_NOT_LINKED");
  });

  it("parses a vendor +json success body", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse(200, { ok: true }, "application/vnd.burgonomics+json")),
    );

    const res = await client(1).get<unknown>("/orders");
    expect(res.data).toEqual({ ok: true });
  });
});

describe("setupHttpAuth token origin scope", () => {
  beforeAll(() => {
    setupHttpAuth();
  });

  function captureFetch(makeResponse: () => Response) {
    const calls: Array<{ url: unknown; init?: RequestInit }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: unknown, init?: RequestInit) => {
        calls.push({ url, init });
        return makeResponse();
      }),
    );
    return calls;
  }

  function authorizationOf(init?: RequestInit): string | undefined {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const key = Object.keys(headers).find((name) => name.toLowerCase() === "authorization");
    return key ? headers[key] : undefined;
  }

  it("attaches the token to a relative (API-origin) request", async () => {
    const calls = captureFetch(() => jsonResponse(200, { ok: true }));
    await httpClient.get("/orders");
    expect(authorizationOf(calls[0]?.init)).toBe("Bearer secret-token");
  });

  it("attaches the token to the configured Functions origin", async () => {
    const calls = captureFetch(() => jsonResponse(200, { ok: true }));
    await httpClient.get("https://fn.test/api/orders");
    expect(authorizationOf(calls[0]?.init)).toBe("Bearer secret-token");
  });

  it("never attaches the token to an unrelated HTTPS origin", async () => {
    const calls = captureFetch(() => jsonResponse(200, { ok: true }));
    await httpClient.get("https://evil.example/orders");
    expect(authorizationOf(calls[0]?.init)).toBeUndefined();
  });

  it("does not force-refresh or retry a 401 from an unrelated origin", async () => {
    firebase.getIdToken.mockClear();
    const calls = captureFetch(() => jsonResponse(401, { code: "UNAUTHENTICATED" }));

    const err = await httpClient.get("https://evil.example/orders").catch((e: unknown) => e);

    expect(err).toBeInstanceOf(AuthenticationError);
    expect(calls).toHaveLength(1);
    expect(firebase.getIdToken.mock.calls.some(([force]) => force === true)).toBe(false);
  });
});
