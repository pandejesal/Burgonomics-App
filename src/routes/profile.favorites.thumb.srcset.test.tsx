/** @vitest-environment jsdom */
/**
 * The favourites list renders a 56px thumbnail per row. It used to pull the
 * full-size menu JPEG for that slot; the row now asks for 96/192/384 WebP
 * candidates and keeps the stored URL as the plain `src` fallback.
 */
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

vi.mock("@tanstack/react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-router")>();
  return {
    ...actual,
    useNavigate: () => vi.fn(),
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

vi.mock("@/core/services/haptics", () => ({
  HapticService: { impact: vi.fn(), selection: vi.fn(), notification: vi.fn() },
}));

const favourites = vi.hoisted(() => ({
  items: [
    {
      id: "fav_photo",
      kind: "product",
      refId: "p1",
      name: "Hero Burger",
      priceLabel: "₹299",
      imageUrl: "/images/menu/classic-burgers/hero-burger.jpg",
      fallbackImageUrl: undefined,
    },
  ],
}));

vi.mock("@/features/favorites/state/favoritesStore", () => ({
  useFavoritesStore: (selector: (s: { items: typeof favourites.items }) => unknown) =>
    selector({ items: favourites.items }),
}));
vi.mock("@/features/favorites/repositories/FavoritesRepository", () => ({
  favoritesRepository: { remove: vi.fn(async () => undefined) },
}));
vi.mock("@/features/cart/repositories/CartRepository", () => ({
  cartRepository: { addItem: vi.fn() },
}));
vi.mock("@/features/menu/repositories/MenuRepository", () => ({
  menuRepository: { listProducts: vi.fn() },
}));
vi.mock("@/features/stores/state/storeStore", () => ({
  useStoreSelection: (selector: (s: { activeStore: unknown }) => unknown) =>
    selector({ activeStore: { id: "store_demo" } }),
}));

import { Route } from "./profile.favorites";

const Page = Route.options.component as () => React.ReactElement;

let host: HTMLDivElement | null = null;

afterEach(() => {
  host?.remove();
  host = null;
  vi.clearAllMocks();
});

describe("profile.favorites — 56px row thumbnail", () => {
  it("serves 96/192/384 WebP candidates and keeps the stored photo as src", async () => {
    host = document.createElement("div");
    document.body.append(host);
    await act(async () => {
      createRoot(host!).render(<Page />);
    });

    const img = host.querySelector("img")!;
    expect(img.getAttribute("src")).toBe("/images/menu/classic-burgers/hero-burger.jpg");
    expect(img.getAttribute("srcset")).toBe(
      "/images/menu/web/classic-burgers-hero-burger-96.webp 96w, " +
        "/images/menu/web/classic-burgers-hero-burger-192.webp 192w, " +
        "/images/menu/web/classic-burgers-hero-burger-384.webp 384w",
    );
    expect(img.getAttribute("sizes")).toBe("56px");
    expect(img.getAttribute("loading")).toBe("lazy");
    expect(img.getAttribute("decoding")).toBe("async");
  });
});
