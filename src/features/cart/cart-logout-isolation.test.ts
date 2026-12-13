/** @vitest-environment jsdom */
/**
 * CUS-04 — the cart must not survive the account that put things in it.
 *
 * `useCartStore` persists at the unscoped key `burg.cart` and nothing cleared
 * it, so on a shared device the next account inherited the previous customer's
 * lines, per-line notes and promo code. This asserts the real
 * `useAuthStore.getState().logout()` path (not a simulated uid change) plus the
 * two uid transitions that keep the intended behaviours: guest→signed-in
 * carry-over stays, account switch is wiped.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CartLine } from "@/features/cart/models";

const fixture = vi.hoisted(() => ({
  logout: vi.fn(),
  unlink: vi.fn(),
  link: vi.fn(),
  clearCache: vi.fn(),
}));

vi.mock("@/features/auth/repositories/AuthRepository", () => ({
  authRepository: { logout: fixture.logout },
}));
vi.mock("@/features/notifications/services/notificationsService", () => ({
  notificationsService: {
    unlinkUserFromDeviceToken: fixture.unlink,
    linkUserToDeviceToken: fixture.link,
  },
}));
vi.mock("@/features/profile/repositories/ProfileRepository", () => ({
  profileRepository: { clearCache: fixture.clearCache, refresh: vi.fn() },
}));
vi.mock("@/core/storage/secureStorage", () => ({
  secureStorage: {
    get: vi.fn(async () => null),
    set: vi.fn(async () => {}),
    remove: vi.fn(async () => {}),
  },
  SECURE_KEYS: { ACCESS_TOKEN: "access", REFRESH_TOKEN: "refresh", USER: "user" },
}));

import { useAuthStore } from "@/features/auth/state/authStore";
import { shouldClearRehydratedCart, useCartStore } from "@/features/cart/state/cartStore";

const line = (lineId: string): CartLine => ({
  lineId,
  productId: `prod_${lineId}`,
  name: "Classic Smash",
  storeId: "str_qa",
  quantity: 1,
  unitPrice: 199,
  price: 199,
  availability: "available",
  modifiers: [],
  notes: "no pickles",
});

const signedIn = (id: string) =>
  useAuthStore.setState({
    status: "authenticated",
    user: { id, phone: "+919825012345", name: "Test" },
    accessToken: `access_${id}`,
    refreshToken: `refresh_${id}`,
  });

const asGuest = () =>
  useAuthStore.setState({
    status: "guest",
    user: null,
    accessToken: null,
    refreshToken: null,
    isBootstrapped: true,
  });

const persistedCart = (): { state?: { lines?: CartLine[]; authoringUid?: string | null } } =>
  JSON.parse(window.localStorage.getItem("burg.cart") ?? "{}") as {
    state?: { lines?: CartLine[]; authoringUid?: string | null };
  };

/** A `burg.cart` payload as a previous session would have written it. */
const seededCartState = (authoringUid?: string | null): Record<string, unknown> => ({
  storeId: "str_qa",
  lines: [line("l1")],
  promo: null,
  priceLockExpiresAt: null,
  ...(authoringUid !== undefined ? { authoringUid } : {}),
});

/**
 * Simulates a cold start: empty in-memory baseline, then the stored payload
 * is replaced wholesale (as a dead previous session left it) and rehydrated
 * under whatever uid is now current.
 */
const rehydrateSeededCart = async (
  state: Record<string, unknown>,
  version = 6,
): Promise<void> => {
  useCartStore.getState().clear();
  window.localStorage.setItem("burg.cart", JSON.stringify({ state, version }));
  await useCartStore.persist.rehydrate();
};

beforeEach(() => {
  vi.clearAllMocks();
  fixture.logout.mockResolvedValue({ success: true, data: null });
  fixture.unlink.mockResolvedValue({ success: true, data: null });
  asGuest();
  useCartStore.getState().clear();
  window.localStorage.clear();
});

describe("CUS-04 — cart is cleared when the signed-in account goes away", () => {
  it("empties the cart (memory and localStorage) on logout", async () => {
    signedIn("usr_a");
    useCartStore.getState().addLine(line("l1"));
    expect(useCartStore.getState().lines).toHaveLength(1);

    await useAuthStore.getState().logout();

    expect(useAuthStore.getState().user).toBeNull();
    expect(useCartStore.getState().lines).toEqual([]);
    expect(useCartStore.getState().storeId).toBeNull();
    // The persisted plaintext entry is emptied too, not just the live store.
    expect(persistedCart().state?.lines ?? []).toEqual([]);
  });

  it("empties the cart when a different account signs in on the same device", () => {
    signedIn("usr_a");
    useCartStore.getState().addLine(line("l1"));

    signedIn("usr_b");

    expect(useCartStore.getState().lines).toEqual([]);
  });

  it("keeps the guest cart when the guest then signs in", () => {
    asGuest();
    useCartStore.getState().addLine(line("l1"));

    signedIn("usr_b");

    expect(useCartStore.getState().lines).toHaveLength(1);
    expect(useCartStore.getState().lines[0].notes).toBe("no pickles");
  });
});

describe("authoring-uid stamp + rehydrate gate — a dead session's cart must not cold-start into the next account", () => {
  it("predicate: legacy/missing author fails closed; only a non-null author differing from the current uid is dropped", () => {
    expect(shouldClearRehydratedCart(undefined, "usr_a")).toBe(true);
    expect(shouldClearRehydratedCart(undefined, null)).toBe(true);
    expect(shouldClearRehydratedCart(null, "usr_a")).toBe(false);
    expect(shouldClearRehydratedCart(null, null)).toBe(false);
    expect(shouldClearRehydratedCart("usr_a", "usr_a")).toBe(false);
    expect(shouldClearRehydratedCart("usr_a", "usr_b")).toBe(true);
    expect(shouldClearRehydratedCart("usr_a", null)).toBe(true);
  });

  it("stamps the signed-in uid into memory and the persisted payload on add", () => {
    signedIn("usr_a");
    useCartStore.getState().addLine(line("l1"));

    expect(useCartStore.getState().authoringUid).toBe("usr_a");
    expect(persistedCart().state?.authoringUid).toBe("usr_a");
  });

  it("stamps an explicit null author for a guest-authored cart", () => {
    asGuest();
    useCartStore.getState().addLine(line("l1"));

    expect(persistedCart().state?.authoringUid).toBeNull();
  });

  it("keeps the cart on rehydrate when the author is the current uid", async () => {
    signedIn("usr_a");

    await rehydrateSeededCart(seededCartState("usr_a"));

    expect(useCartStore.getState().lines).toHaveLength(1);
    expect(useCartStore.getState().lines[0].notes).toBe("no pickles");
    expect(useCartStore.getState().status).toBe("ready");
  });

  it("clears on rehydrate when a non-null author differs from the current uid", async () => {
    signedIn("usr_b");

    await rehydrateSeededCart(seededCartState("usr_a"));

    expect(useCartStore.getState().lines).toEqual([]);
    expect(useCartStore.getState().storeId).toBeNull();
    // The stored plaintext payload is emptied too, not just the live store.
    expect(persistedCart().state?.lines ?? []).toEqual([]);
  });

  it("clears on rehydrate when the author's session is dead (restored as guest)", async () => {
    asGuest();

    await rehydrateSeededCart(seededCartState("usr_a"));

    expect(useCartStore.getState().lines).toEqual([]);
  });

  it("keeps a guest-authored (null) cart on rehydrate for a signed-in user", async () => {
    signedIn("usr_b");

    await rehydrateSeededCart(seededCartState(null));

    expect(useCartStore.getState().lines).toHaveLength(1);
  });

  it("fails closed on a legacy payload with no authoring uid (pre-v6)", async () => {
    signedIn("usr_a");

    await rehydrateSeededCart(seededCartState(), 5);

    expect(useCartStore.getState().lines).toEqual([]);
    expect(useCartStore.getState().storeId).toBeNull();
  });

  it("fails closed on a same-version payload whose authoring uid was stripped", async () => {
    asGuest();

    await rehydrateSeededCart(seededCartState(), 6);

    expect(useCartStore.getState().lines).toEqual([]);
  });
});
