import { describe, expect, it, vi } from "vitest";

/**
 * The Capacitor plugin proxy answers every property access, including `.then`.
 * An async function that resolves with the proxy itself is therefore treated as
 * a thenable and the promise machinery calls `Network.then()`, which throws
 * `"Network.then()" is not implemented on android` on a real device. This is the
 * exact console error the first Android launch produced; the loader must resolve
 * with a plain wrapper instead.
 */
const plugin = vi.hoisted(() => ({
  getStatus: vi.fn(async () => ({ connected: true })),
  addListener: vi.fn(async () => ({ remove: async () => {} })),
  then: vi.fn((_resolve: unknown, reject: (error: Error) => void) => {
    reject(new Error("the plugin proxy was resolved as a thenable"));
  }),
}));

vi.mock("@capacitor/network", () => ({ Network: plugin }));

import { loadNativeNetworkClient } from "./networkClient";

describe("loadNativeNetworkClient", () => {
  it("resolves with a plain wrapper, never the thenable plugin proxy", async () => {
    const client = await loadNativeNetworkClient();
    expect(client).not.toBe(plugin);
    expect("then" in client).toBe(false);
    expect(plugin.then).not.toHaveBeenCalled();

    const status = await client.getStatus();
    expect(status.connected).toBe(true);
    expect(plugin.getStatus).toHaveBeenCalledTimes(1);

    await client.addListener("networkStatusChange", () => {});
    expect(plugin.addListener).toHaveBeenCalledWith("networkStatusChange", expect.any(Function));
  });
});
