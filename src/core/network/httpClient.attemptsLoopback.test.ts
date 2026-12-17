import { afterEach, describe, expect, it, vi } from "vitest";
import { HttpClient } from "@/core/network/httpClient";
import { ServerError } from "@/core/errors";

const BASE = "https://api.test";

function client(attempts = 1, baseUrl = BASE) {
  return new HttpClient({ baseUrl, timeoutMs: 5000, retry: { attempts, backoffMs: 0 } });
}

afterEach(() => vi.unstubAllGlobals());

function stubFetch(impl: (url: string, init?: RequestInit) => Promise<Response>) {
  const fetchMock = vi.fn(impl);
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("attempts: 0 still makes one attempt", () => {
  it.each(["GET", "PUT", "DELETE"] as const)("fetches once for %s", async (method) => {
    const fetchMock = stubFetch(async () => Response.json({ ok: true }));
    const c = client(0);
    const res =
      method === "GET"
        ? await c.get("/orders")
        : method === "PUT"
          ? await c.put("/orders", {})
          : await c.delete("/orders");
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("fetches once before surfacing a retryable 500", async () => {
    const fetchMock = stubFetch(
      async () =>
        new Response(JSON.stringify({}), {
          status: 500,
          headers: { "content-type": "application/json" },
        }),
    );
    const err = await client(0)
      .get("/orders")
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ServerError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("shared dev-loopback cleartext allowance", () => {
  it.each([
    "http://localhost:8080",
    "http://127.0.0.1:8080",
    "http://[::1]:8080",
    "http://10.0.2.2:8080",
  ])("constructor accepts loopback base %s", (baseUrl) => {
    expect(() => client(1, baseUrl)).not.toThrow();
  });

  it("constructor still rejects remote cleartext bases", () => {
    expect(() => client(1, "http://10.0.0.5:8080")).toThrow(/Refusing cleartext API base URL/);
    expect(() => client(1, "http://api.example.test:8080")).toThrow(
      /Refusing cleartext API base URL/,
    );
  });

  it.each(["http://[::1]:5001/orders", "http://10.0.2.2:5001/orders"])(
    "resolveUrl allows loopback absolute %s",
    async (url) => {
      const fetchMock = stubFetch(async () => Response.json({ ok: true }));
      await client().get(url);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(String(fetchMock.mock.calls[0]?.[0])).toBe(url);
    },
  );

  it("relative requests use a [::1] constructor base", async () => {
    const fetchMock = stubFetch(async () => Response.json({ ok: true }));
    await client(1, "http://[::1]:8080").get("/orders");
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe("http://[::1]:8080/orders");
  });
});
