/**
 * Cold-start hydration gate: persist must not read the guest scope before
 * auth bootstrap completes (uid unknown, not "guest"), or a signed-in
 * session briefly sees the previous device user's addresses.
 *
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

interface MockAuthState {
  user: { id: string; phone: string } | null;
  isBootstrapped: boolean;
}

const h = vi.hoisted(() => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  authStore: null as any,
}));

vi.mock("@/features/auth/state/authStore", async () => {
  const { create } = await import("zustand");
  h.authStore = create<MockAuthState>()(() => ({ user: null, isBootstrapped: false }));
  return { useAuthStore: h.authStore };
});

const guestAddress = { id: "addr_guest", label: "home", isDefault: true };
const ownAddress = { id: "addr_uid_a", label: "work", isDefault: true };

function seedScopes(): void {
  window.localStorage.setItem(
    "burg.addresses",
    JSON.stringify({ state: { addresses: [guestAddress], selectedId: "addr_guest" }, version: 1 }),
  );
  window.localStorage.setItem(
    "burg.addresses::uid_a",
    JSON.stringify({ state: { addresses: [ownAddress], selectedId: "addr_uid_a" }, version: 1 }),
  );
}

beforeEach(() => {
  vi.resetModules();
  window.localStorage.clear();
  seedScopes();
  // The mocked factory's store can survive resetModules; return it to the
  // pre-bootstrap idle state before the next addressStore import.
  h.authStore?.setState({ user: null, isBootstrapped: false });
});

describe("addressStore cold-start hydration", () => {
  it("stays empty pre-bootstrap, then hydrates only the signed-in scope", async () => {
    const { useAddressStore } = await import("@/features/addresses/state/addressStore");

    expect(useAddressStore.persist.getOptions().skipHydration).toBe(true);
    expect(useAddressStore.getState().addresses).toEqual([]);

    h.authStore.setState({
      user: { id: "uid_a", phone: "9999999999" },
      isBootstrapped: true,
    });

    expect(useAddressStore.getState().addresses).toEqual([ownAddress]);
    expect(useAddressStore.getState().selectedId).toBe("addr_uid_a");
  });

  it("hydrates the guest scope once bootstrap confirms a guest", async () => {
    const { useAddressStore } = await import("@/features/addresses/state/addressStore");

    expect(useAddressStore.getState().addresses).toEqual([]);

    h.authStore.setState({ user: null, isBootstrapped: true });

    expect(useAddressStore.getState().addresses).toEqual([guestAddress]);
  });
});
