import type { NetworkPlugin } from "@capacitor/network";

/** The slice of the native Network plugin the connectivity hook uses. */
export type NativeNetworkClient = Pick<NetworkPlugin, "getStatus" | "addListener">;

/**
 * Load the installed native Network plugin.
 *
 * This is the only place the SDK module is reached, so tests can replace the
 * I/O boundary (how the client is obtained) instead of re-mocking the vendor
 * module registry. It performs no status calls and no fallback logic.
 */
export async function loadNativeNetworkClient(): Promise<NativeNetworkClient> {
  const { Network } = await import("@capacitor/network");
  // Never resolve an async function with the Capacitor plugin proxy itself:
  // the proxy answers every property access, including `.then`, so the promise
  // machinery treats it as a thenable and calls `Network.then()`, which throws
  // `"Network.then()" is not implemented on android`. Resolve with a plain
  // object that closes over the real methods instead.
  return {
    getStatus: () => Network.getStatus(),
    addListener: (eventName, listener) => Network.addListener(eventName, listener),
  };
}
