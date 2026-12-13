import { beforeEach, describe, expect, it, vi } from "vitest";
import { ok } from "@/core/network/http";

const firestore = vi.hoisted(() => ({
  getBanners: vi.fn(),
  getCategories: vi.fn(),
  getFeaturedOffers: vi.fn(),
  getBestSellers: vi.fn(),
  getPopularCombos: vi.fn(),
  getRecommendations: vi.fn(),
  getQuickReorder: vi.fn(),
}));

vi.mock("@/core/services/firebase/firestoreService", () => ({ firestoreService: firestore }));
vi.mock("@/features/menu/services/menuService", () => ({
  menuService: { listHomeCatalog: vi.fn() },
}));

import { menuService } from "@/features/menu/services/menuService";
import { homeService } from "./homeService";

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(menuService.listHomeCatalog).mockResolvedValue(ok({ products: [], categories: [] }));
  firestore.getBanners.mockResolvedValue([]);
  firestore.getCategories.mockResolvedValue([]);
  firestore.getFeaturedOffers.mockResolvedValue([]);
  firestore.getBestSellers.mockResolvedValue([]);
  firestore.getPopularCombos.mockResolvedValue([]);
  firestore.getRecommendations.mockResolvedValue([]);
  firestore.getQuickReorder.mockResolvedValue({ items: [], degraded: false });
});

describe("Home aggregate does not load order history", () => {
  it("never calls the quick-reorder reader, even for a signed-in customer", async () => {
    const result = await homeService.getHome("store-A", "uid-1");

    expect(result.success).toBe(true);
    expect(firestore.getQuickReorder).not.toHaveBeenCalled();
    if (!result.success) throw new Error(result.error.message);
    expect(result.data.quickReorder).toEqual([]);
  });

  it("issues zero history reads for a guest", async () => {
    const result = await homeService.getHome("store-A");
    expect(result.success).toBe(true);
    expect(firestore.getQuickReorder).not.toHaveBeenCalled();
  });

  it("does not advertise a recently-viewed rail that can never exist", async () => {
    const result = await homeService.getHome("store-A", "uid-1");
    expect(result.success).toBe(true);
    if (!result.success) throw new Error(result.error.message);
    // No `users/{uid}/recentViews` collection is written anywhere, so a
    // server read could only ever return []. The field was removed (not
    // stubbed): Home must not promise a rail that can never exist.
    expect(result.data).not.toHaveProperty("recentlyViewed");
    expect("getRecentlyViewed" in homeService).toBe(false);
  });
});
