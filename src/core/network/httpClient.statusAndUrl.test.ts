import { afterEach, describe, expect, it, vi } from "vitest";
import { HttpClient } from "@/core/network/httpClient";
import { ServerError } from "@/core/errors";

const BASE = "https://api.test";

function client(attempts = 1) {
  return new HttpClient({
    baseUrl: BASE,
    timeoutMs: 5000,
    retry: { attempts, backoffMs: 0 },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("HttpClient status before body parsing", () => {
  it("retries a 502 whose JSON-labelled body is not JSON, as ServerError", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response("<html>Bad Gateway</html>", {
          status: 502,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const err = await client(3)
      .get("/orders")
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ServerError);
    expect((err as ServerError).status).toBe(502);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("retries a non-JSON 502 as ServerError instead of failing to parse", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response("<html>Bad Gateway</html>", {
          status: 502,
          headers: { "content-type": "text/html" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const err = await client(2)
      .get("/orders")
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ServerError);
    expect((err as ServerError).status).toBe(502);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("resolves a 200 with a malformed JSON body as null data", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response("not json", {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      ),
    );

    const res = await client().get("/orders");

    expect(res.status).toBe(200);
    expect(res.data).toBeNull();
  });
});

describe("HttpClient absolute URL guard", () => {
  function stubOkFetch() {
    const fetchMock = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it("allows relative paths, same-origin, and HTTPS Functions origins", async () => {
    const fetchMock = stubOkFetch();

    await client().get("/orders");
    await client().get(`${BASE}/orders`);
    // The Functions API may live on another HTTPS origin.
    await client().get("https://functions.example/orders");

    const urls = (fetchMock.mock.calls as unknown[][]).map(([url]) => String(url));
    expect(urls).toEqual([`${BASE}/orders`, `${BASE}/orders`, "https://functions.example/orders"]);
  });

  it("allows a dev-loopback HTTP Functions emulator", async () => {
    const fetchMock = stubOkFetch();
    await client().get("http://localhost:5001/demo/us-central1/api/orders");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(["http://api.test/orders", "http://evil.test/orders", "http://10.0.0.5/orders"])(
    "rejects cleartext remote absolute URL %s before any fetch",
    async (url) => {
      const fetchMock = stubOkFetch();

      await expect(client().get(url)).rejects.toThrow(/cleartext absolute URL/i);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );
});
