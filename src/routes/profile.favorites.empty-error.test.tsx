/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

vi.mock("@tanstack/react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-router")>();
  const navigate = vi.fn();
  return {
    ...actual,
    useNavigate: () => navigate,
    Link: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
    createFileRoute: (path: string) => (opts: Record<string, unknown>) => ({
      ...opts,
      options: opts,
      _$path: path,
    }),
  };
});

vi.mock("@/features/auth/components/ProtectedRoute", () => ({
  ProtectedRoute: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock("@/shared/layouts/AppShell", () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock("@/shared/components/common/SafeImage", () => ({ SafeImage: () => null }));
vi.mock("@/core/services/haptics", () => ({
  HapticService: {
    impact: vi.fn(async () => undefined),
    selection: vi.fn(async () => undefined),
    notification: vi.fn(async () => undefined),
  },
}));
vi.mock("@/core/errors/userMessages", () => ({
  toUserMessage: (res: { error?: { message?: string } }) =>
    res.error?.message ?? "Something went wrong. Please try again.",
}));

type Fav = { id: string; kind: string; refId: string; name: string; priceLabel?: string };
const state = vi.hoisted(() => ({
  items: [{ id: "fav_1", kind: "product", refId: "p1", name: "Ghost Burger" }] as Fav[],
}));
const remove = vi.hoisted(() => vi.fn());

vi.mock("@/features/favorites/state/favoritesStore", () => ({
  useFavoritesStore: (selector: (s: { items: Fav[] }) => unknown) =>
    selector({ items: state.items }),
}));
vi.mock("@/features/favorites/repositories/FavoritesRepository", () => ({
  favoritesRepository: { remove: (id: string) => remove(id) },
}));
vi.mock("@/features/cart/repositories/CartRepository", () => ({
  cartRepository: { addItem: vi.fn(async () => ({ success: true, data: {} })) },
}));
vi.mock("@/features/menu/repositories/MenuRepository", () => ({
  menuRepository: { listProducts: vi.fn(async () => ({ success: true, data: { items: [] } })) },
}));
vi.mock("@/features/stores/state/storeStore", () => ({
  useStoreSelection: (selector: (s: { activeStore: unknown }) => unknown) =>
    selector({ activeStore: { id: "store_demo" } }),
}));

import { Route } from "./profile.favorites";
import { toast } from "sonner";

const Page = Route.options.component as () => React.ReactElement;

async function mount() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<Page />);
  });
  return {
    container,
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

async function typeSearch(container: HTMLElement, value: string) {
  const input = container.querySelector<HTMLInputElement>('input[type="search"]');
  expect(input).not.toBeNull();
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(
      input,
      value,
    );
    input!.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return input!;
}

function buttonByText(container: HTMLElement, text: string) {
  return [...container.querySelectorAll("button")].find((b) => b.textContent?.includes(text));
}

beforeEach(() => {
  vi.mocked(toast.error).mockClear();
  vi.mocked(toast.success).mockClear();
  remove.mockReset();
  remove.mockResolvedValue({ success: true, data: undefined });
});

describe("profile.favorites empty/error UX", () => {
  it("search with no matches shows a clear-search state, not the true-empty state, and clearing restores the list", async () => {
    const { container, unmount } = await mount();
    await typeSearch(container, "zzz-nope");
    expect(container.textContent).toContain("No matches for");
    expect(container.textContent).toContain("zzz-nope");
    expect(container.textContent).not.toContain("No favourite products yet");

    const clear = buttonByText(container, "Clear search");
    expect(clear).toBeTruthy();
    await act(async () => {
      clear!.click();
    });
    expect(container.textContent).toContain("Ghost Burger");
    unmount();
  });

  it("switching tabs clears a stale search query instead of filtering the new tab", async () => {
    const { container, unmount } = await mount();
    await typeSearch(container, "zzz-nope");
    expect(container.textContent).toContain("No matches for");
    await act(async () => {
      buttonByText(container, "Combos")!.click();
    });
    // Combos has no favourites: true-empty copy, not the stale search copy.
    expect(container.textContent).toContain("No favourite combos yet");
    expect(container.textContent).not.toContain("No matches for");
    unmount();
  });

  it("surfaces a remove failure instead of failing silently", async () => {
    remove.mockResolvedValue({
      success: false,
      error: { code: "WRITE_FAILED", message: "could not save" },
    });
    const { container, unmount } = await mount();
    const btn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove Ghost Burger from favourites"]',
    );
    expect(btn).not.toBeNull();
    await act(async () => {
      btn!.click();
    });
    expect(toast.error).toHaveBeenCalledWith(
      expect.stringContaining("Couldn't remove Ghost Burger"),
      expect.anything(),
    );
    expect(toast.success).not.toHaveBeenCalledWith("Removed from favourites");
    unmount();
  });

  it("surfaces a thrown remove error instead of an unhandled rejection", async () => {
    remove.mockRejectedValue(new Error("network down"));
    const { container, unmount } = await mount();
    const btn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove Ghost Burger from favourites"]',
    );
    await act(async () => {
      btn!.click();
    });
    expect(toast.error).toHaveBeenCalledWith(
      expect.stringContaining("Couldn't remove Ghost Burger"),
      expect.anything(),
    );
    unmount();
  });
});
