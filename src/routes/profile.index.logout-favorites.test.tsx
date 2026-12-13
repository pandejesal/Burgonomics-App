/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configureAuthUidSource } from "@/features/auth/utils/scopedPersistence";
import { useFavoritesStore } from "@/features/favorites/state/favoritesStore";
import { favoritesRepository } from "@/features/favorites/repositories/FavoritesRepository";
import type { Favorite } from "@/features/favorites/models";
import { useProfileStore } from "@/features/profile/state/profileStore";
import { profileRepository } from "@/features/profile/repositories/ProfileRepository";

const mocks = vi.hoisted(() => ({
  uid: "account-a" as string | null,
  notify: null as ((state: { user: { id: string } | null }) => void) | null,
  logout: vi.fn(async () => {}),
  navigate: vi.fn(async (_options: unknown) => {}),
}));

function authenticate(nextUid: string | null): void {
  mocks.uid = nextUid;
  mocks.notify?.({ user: nextUid ? { id: nextUid } : null });
}

// Register the fake uid source the messy way the real authStore does, so the
// real favorites store re-scopes on sign-out exactly as in production.
configureAuthUidSource({
  getUid: () => mocks.uid,
  subscribe: (listener) => {
    mocks.notify = listener as unknown as typeof mocks.notify;
    return () => {};
  },
});

interface MockAuthState {
  user: { id: string; phone: string; name: string } | null;
  status: string;
  logout: typeof mocks.logout;
}

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: Record<string, unknown>) => ({ options }),
  useNavigate: () => mocks.navigate,
}));
vi.mock("@/shared/layouts/AppShell", () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => <main>{children}</main>,
}));
vi.mock("@/features/auth/state/authStore", () => {
  const currentState = (): MockAuthState => ({
    user: mocks.uid ? { id: mocks.uid, phone: "9876543210", name: "Asha" } : null,
    status: mocks.uid ? "authenticated" : "guest",
    logout: mocks.logout,
  });
  const useAuthStore = Object.assign(
    <T,>(selector?: (state: MockAuthState) => T): T =>
      (selector ? selector(currentState()) : currentState()) as T,
    { getState: currentState },
  );
  return {
    useAuthStore,
    selectIsAuthenticated: (state: MockAuthState) =>
      state.status === "authenticated" && !!state.user?.id,
  };
});
vi.mock("@/features/profile/repositories/ProfileRepository", () => ({
  profileRepository: { hydrateFromAuth: vi.fn(), clearCache: vi.fn() },
}));
vi.mock("@/features/profile/components/ProfileHeader", () => ({
  ProfileHeader: () => <div>Profile header</div>,
}));
vi.mock("@/features/profile/components/ProfileMenuList", () => ({
  ProfileMenuList: ({
    title,
    items,
  }: {
    title?: string;
    items: Array<{ id: string; label: string; onClick?: () => void }>;
  }) => (
    <div>
      {title ? <h2>{title}</h2> : null}
      {items.map((item) =>
        item.onClick ? (
          <button key={item.id} type="button" onClick={item.onClick}>
            {item.label}
          </button>
        ) : (
          <span key={item.id}>{item.label}</span>
        ),
      )}
    </div>
  ),
}));
vi.mock("@/features/profile/components/GuestProfilePrompt", () => ({
  GuestProfilePrompt: () => null,
}));
vi.mock("@/shared/components/common/ConfirmDialog", () => ({
  ConfirmDialog: ({
    open,
    onConfirm,
    confirmLabel,
  }: {
    open: boolean;
    onConfirm: () => void;
    confirmLabel: string;
  }) =>
    open ? (
      <button type="button" onClick={() => void onConfirm()}>
        {confirmLabel}
      </button>
    ) : null,
}));
vi.mock("@/shared/hooks/useHydrated", () => ({ useHydrated: () => true }));

import { Route } from "./profile.index";

const Page = (Route as unknown as { options: { component: React.ComponentType } }).options
  .component;

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const guestFavorite: Favorite = {
  id: "fav-guest",
  kind: "product",
  refId: "product-guest",
  name: "Guest favorite",
  addedAt: 2,
};
const signedFavorite: Favorite = {
  id: "fav-signed",
  kind: "product",
  refId: "product-signed",
  name: "Signed favorite",
  addedAt: 3,
};

let container: HTMLDivElement;
let root: Root;

function buttonByLabel(label: string, pickLast = false): HTMLButtonElement {
  const matches = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).filter(
    (button) => button.textContent?.trim() === label,
  );
  const button = pickLast ? matches[matches.length - 1] : matches[0];
  if (!button) throw new Error(`button not found: ${label}`);
  return button;
}

beforeEach(() => {
  localStorage.clear();
  authenticate(null);
  useFavoritesStore.getState().clear();
  useFavoritesStore.getState().add(guestFavorite);
  authenticate("account-a");
  useFavoritesStore.getState().add(signedFavorite);
  useProfileStore.getState().hydrateFromAuth({
    id: "account-a",
    phone: "9876543210",
    name: "Asha",
  });

  mocks.logout.mockReset();
  // Mirror production logout(): dropping the uid re-scopes favorites to the
  // guest scope (guest rows restored, signed-in scope left untouched).
  mocks.logout.mockImplementation(async () => {
    authenticate(null);
  });
  mocks.navigate.mockReset();
  mocks.navigate.mockResolvedValue(undefined);
  vi.mocked(profileRepository.clearCache).mockClear();

  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("Profile logout favorites handling", () => {
  it("preserves guest favorites restored by logout instead of clearing them", async () => {
    const clearSpy = vi.spyOn(favoritesRepository, "clear");

    act(() => {
      root.render(<Page />);
    });
    expect(useFavoritesStore.getState().items).toEqual([signedFavorite]);

    await act(async () => {
      buttonByLabel("Log out").click();
      await Promise.resolve();
    });
    await act(async () => {
      buttonByLabel("Log out", true).click();
      await Promise.resolve();
    });

    expect(mocks.logout).toHaveBeenCalledTimes(1);
    expect(clearSpy).not.toHaveBeenCalled();
    // logout() re-scoped to the guest rows; nothing after it may erase them.
    expect(useFavoritesStore.getState().items).toEqual([guestFavorite]);
    expect(localStorage.getItem("burg.favorites.local")).toContain("fav-guest");
    expect(localStorage.getItem("burg.favorites.local")).not.toContain("fav-signed");
    // The signed-in scope is kept intact for the returning account.
    expect(localStorage.getItem("burg.favorites.local::account-a")).toContain("fav-signed");
    // Profile cache is still cleared and the user still lands on Home.
    expect(profileRepository.clearCache).toHaveBeenCalledTimes(1);
    expect(useProfileStore.getState().profile).toBeNull();
    expect(mocks.navigate).toHaveBeenCalledWith({ to: "/home", replace: true });
  });
});
