/**
 * The favorites service is a DEV-only mock: in a production build (DEV=false)
 * add/remove must fail closed with a non-retryable config error, never
 * report a simulated success as if a backend had persisted the change.
 */
import { afterEach, describe, expect, it } from "vitest";
import { favoritesService } from "./favoritesService";
import type { Favorite } from "@/features/favorites/models";

const env = import.meta.env as unknown as Record<string, unknown>;
const savedDev = env.DEV;

const favorite: Favorite = {
  id: "fav-a",
  kind: "product",
  refId: "product-a",
  name: "A's favorite",
  addedAt: 1,
};

afterEach(() => {
  env.DEV = savedDev;
});

describe("favoritesService mock gate", () => {
  it("succeeds in DEV builds", async () => {
    env.DEV = true;

    await expect(favoritesService.add(favorite)).resolves.toMatchObject({
      success: true,
      data: favorite,
    });
    await expect(favoritesService.remove(favorite.id)).resolves.toMatchObject({
      success: true,
      data: { id: favorite.id },
    });
  });

  it("fails closed for add/remove when DEV is false", async () => {
    env.DEV = false;

    const added = await favoritesService.add(favorite);
    const removed = await favoritesService.remove(favorite.id);

    for (const res of [added, removed]) {
      expect(res.success).toBe(false);
      if (res.success) continue;
      expect(res.error.code).toBe("FAVORITES_NOT_CONFIGURED");
      expect(res.error.retryable).not.toBe(true);
      expect(res.error.message.length).toBeGreaterThan(0);
    }
  });
});
