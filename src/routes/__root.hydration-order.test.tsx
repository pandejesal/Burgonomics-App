/** @vitest-environment jsdom */
/**
 * W18-R1 F05: RootComponent used to rehydrate every uid-scoped store BEFORE
 * auth bootstrap completed. Before bootstrap the persistence scope resolves to
 * the GUEST key (uid is unknown, not "guest"), so a signed-in cold start briefly
 * adopted the previous device user's rows into memory, defeating the cold-start
 * gate addressStore documents. The scoped stores now hydrate in the bootstrap
 * `finally`; only true device-level stores (outlet selection / settings) still
 * hydrate immediately. The PROFILE cache holds account PII (name/phone/email/
 * DOB), so it moved into the auth-gated group too.
 *
 * The real addressStore is mounted (it owns the documented privacy gate); the
 * other stores are recording stubs so the ordering itself is observable.
 */
import * as React from "react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const h = vi.hoisted(() => ({
  authStore: null as any,
  pending: null as Promise<void> | null,
  resolvePending: null as (() => void) | null,
  calls: [] as string[],
}));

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

vi.mock("@tanstack/react-router", () => ({
  createRootRouteWithContext: () => (opts: Record<string, unknown>) => ({
    ...opts,
    options: opts,
    useRouteContext: () => ({ queryClient: {} }),
  }),
  Outlet: () => null,
  Link: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  useRouter: () => ({ invalidate: vi.fn() }),
  HeadContent: () => null,
  Scripts: () => null,
}));
vi.mock("@tanstack/react-query", () => ({
  QueryClient: class {},
  QueryClientProvider: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
}));
vi.mock("../lib/error-reporting", () => ({ reportAppError: vi.fn() }));
vi.mock("@/shared/components/feedback/AppToaster", () => ({ AppToaster: () => null }));
vi.mock("@/shared/hooks/useOnlineStatus", () => ({ useOnlineStatus: vi.fn() }));
vi.mock("@/core/constants/app", () => ({ APP: { name: "Burgonomics", tagline: "Test" } }));
vi.mock("@/core/logging/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn() } }));
vi.mock("@/shared/components/common/BrandMascot", () => ({ BrandMascot: () => null }));
vi.mock("@/core/config/env", () => ({
  appConfig: { integrations: { razorpayKeyId: "", paymentsApiBaseUrl: "" } },
  isDev: () => false,
}));
vi.mock("@/shared/components/error", () => ({
  GlobalErrorBoundary: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  GlobalErrorFallback: () => null,
}));
vi.mock("@/shared/error/browserErrorSink", () => ({ attachBrowserErrorSink: () => () => {} }));
vi.mock("@/shared/components/common/RouteA11y", () => ({ RouteA11y: () => null }));
vi.mock("@/shared/platform/platform", () => ({ getPlatform: () => "web" }));
vi.mock("@/shared/components/common/ConsumerRouteTransition", () => ({
  ConsumerRouteTransition: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
}));
vi.mock("@/core/network/authSetup", () => ({ setupHttpAuth: vi.fn(async () => {}) }));
vi.mock("@/features/auth/state/sessionWatch", () => ({ watchAuthSession: vi.fn(() => () => {}) }));
vi.mock("@/features/profile/repositories/ProfileRepository", () => ({
  profileRepository: { hydrateFromAuth: vi.fn() },
}));

vi.mock("@/features/auth/state/authStore", async () => {
  const { create } = await import("zustand");
  h.authStore = create(() => ({
    user: null as { id: string; phone: string } | null,
    isBootstrapped: false,
    bootstrap: () => h.pending,
  }));
  return { useAuthStore: h.authStore };
});

vi.mock("@/features/cart/state/cartStore", () => ({
  useCartStore: {
    persist: {
      rehydrate: () => {
        h.calls.push("cart");
      },
    },
  },
}));
vi.mock("@/features/stores/state/storeStore", () => ({
  useStoreSelection: {
    persist: {
      rehydrate: () => {
        h.calls.push("storeSelection");
      },
    },
  },
}));
// The checkout store keeps its REAL persist configuration (skipHydration etc.)
// so the ordering assertion below exercises the actual option, not a stub-only
// claim; only rehydrate is recorded.
vi.mock("@/features/checkout/state/checkoutStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/checkout/state/checkoutStore")>();
  actual.useCheckoutStore.persist.rehydrate = (() => {
    h.calls.push("checkout");
    return Promise.resolve();
  }) as typeof actual.useCheckoutStore.persist.rehydrate;
  return { useCheckoutStore: actual.useCheckoutStore };
});
vi.mock("@/features/orders/state/ordersStore", () => ({
  useOrdersStore: {
    persist: {
      rehydrate: () => {
        h.calls.push("orders");
      },
    },
  },
}));
vi.mock("@/features/profile/state/profileStore", () => ({
  useProfileStore: {
    persist: {
      rehydrate: () => {
        h.calls.push("profile");
      },
    },
  },
}));
vi.mock("@/features/favorites/state/favoritesStore", () => ({
  useFavoritesStore: {
    persist: {
      rehydrate: () => {
        h.calls.push("favorites");
      },
    },
  },
}));
vi.mock("@/features/notifications/state/notificationsStore", () => ({
  useNotificationsStore: {
    persist: {
      rehydrate: () => {
        h.calls.push("notifications");
      },
    },
  },
}));
vi.mock("@/features/settings/state/settingsStore", () => {
  const useSettingsStore = Object.assign(
    (selector: (s: { theme: string }) => unknown) => selector({ theme: "light" }),
    {
      persist: {
        rehydrate: () => {
          h.calls.push("settings");
        },
      },
    },
  );
  return {
    useSettingsStore,
    applyThemePreference: vi.fn(),
    bootstrapThemeAuthority: vi.fn(),
    readSystemPrefersDark: () => false,
    watchSystemTheme: () => () => {},
  };
});
vi.mock("@/features/menu/state/searchStore", () => ({
  useSearchStore: {
    persist: {
      rehydrate: () => {
        h.calls.push("search");
      },
    },
  },
}));

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.resetModules();
  window.localStorage.clear();
  seedScopes();
  h.calls.length = 0;
  h.pending = new Promise<void>((resolve) => {
    h.resolvePending = resolve;
  });
  // The mocked factory's store can survive resetModules; return it to the
  // pre-bootstrap idle state before the next import.
  h.authStore?.setState({ user: null, isBootstrapped: false });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

const SCOPE_STORES = [
  "cart",
  "checkout",
  "orders",
  "favorites",
  "notifications",
  "search",
  // The profile cache carries account PII, so it hydrates only after auth.
  "profile",
];
const DEVICE_STORES = ["storeSelection", "settings"];

async function mountRoot() {
  // Import the real addressStore first so its persist API can be spied before
  // RootComponent's effect runs; __root shares the same module instance.
  const { useAddressStore } = await import("@/features/addresses/state/addressStore");
  const addressRehydrate = vi.spyOn(useAddressStore.persist, "rehydrate");
  const { Route } = await import("./__root");
  const RootComponent = (Route as unknown as { options: { component: React.ComponentType } })
    .options.component;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(<RootComponent />);
  });
  await act(async () => {});
  return { useAddressStore, addressRehydrate };
}

describe("RootComponent rehydrates uid-scoped stores only after auth bootstrap", () => {
  it("never exposes guest rows while bootstrap is pending, then hydrates the signed-in scope", async () => {
    // Real persist configuration: the checkout store itself refuses to
    // auto-hydrate, so the root is the only thing that may trigger it.
    const { useCheckoutStore } = await import("@/features/checkout/state/checkoutStore");
    expect(useCheckoutStore.persist.getOptions().skipHydration).toBe(true);
    const guestCheckoutRow = JSON.stringify({ state: { orderNotes: "guest draft" }, version: 4 });
    window.localStorage.setItem("burg.checkout", guestCheckoutRow);

    const { useAddressStore, addressRehydrate } = await mountRoot();

    // Bootstrap is still pending: the scoped stores (and the real address
    // store) have not touched storage, so the guest scope's rows are never in
    // memory. Device-level stores hydrate immediately.
    expect(h.calls).toEqual(expect.arrayContaining(DEVICE_STORES));
    for (const name of SCOPE_STORES) expect(h.calls).not.toContain(name);
    expect(addressRehydrate).not.toHaveBeenCalled();
    // The guest checkout draft is neither read into memory nor consumed.
    expect(useCheckoutStore.getState().orderNotes).toBe("");
    expect(window.localStorage.getItem("burg.checkout")).toBe(guestCheckoutRow);
    expect(useAddressStore.getState().addresses).toEqual([]);
    expect(useAddressStore.getState().selectedId).toBeNull();

    // Bootstrap lands a signed-in session: scoped stores hydrate now, and the
    // address store adopts ONLY the signed-in scope.
    h.authStore.setState({ user: { id: "uid_a", phone: "9999999999" }, isBootstrapped: true });
    await act(async () => h.resolvePending?.());
    await act(async () => {});
    for (const name of SCOPE_STORES) expect(h.calls).toContain(name);
    expect(addressRehydrate).toHaveBeenCalled();
    expect(useAddressStore.getState().addresses).toEqual([ownAddress]);
    expect(useAddressStore.getState().selectedId).toBe("addr_uid_a");
  });

  it("keeps identity switching and sign-out re-scoping via onAuthUidChange", async () => {
    const { useAddressStore } = await mountRoot();
    h.authStore.setState({ user: { id: "uid_a", phone: "9999999999" }, isBootstrapped: true });
    await act(async () => h.resolvePending?.());
    await act(async () => {});
    expect(useAddressStore.getState().addresses).toEqual([ownAddress]);

    // Account switch: the next uid's (empty) scope replaces A's rows.
    h.authStore.setState({ user: { id: "uid_b", phone: "8888888888" }, isBootstrapped: true });
    expect(useAddressStore.getState().addresses).toEqual([]);

    // Sign-out: back to the guest scope, never the previous account's rows.
    h.authStore.setState({ user: null, isBootstrapped: true });
    expect(useAddressStore.getState().addresses).toEqual([guestAddress]);
    expect(useAddressStore.getState().selectedId).toBe("addr_guest");
  });

  it("hydrates the guest scope once bootstrap confirms a guest", async () => {
    const { useAddressStore } = await mountRoot();
    expect(useAddressStore.getState().addresses).toEqual([]);

    h.authStore.setState({ user: null, isBootstrapped: true });
    await act(async () => h.resolvePending?.());
    await act(async () => {});

    expect(useAddressStore.getState().addresses).toEqual([guestAddress]);
  });

  it("does not rehydrate the uid-scoped search store from the search route", () => {
    // RootComponent owns the post-bootstrap hydration; searchStore re-scopes via
    // its own onAuthUidChange listener. A route-level rehydrate would read the
    // guest scope before bootstrap completes on a cold deep link.
    const source = readFileSync(resolve(__dirname, "search.tsx"), "utf8");
    expect(source).not.toMatch(/useSearchStore\.persist\.rehydrate\s*\(/);
  });
});
