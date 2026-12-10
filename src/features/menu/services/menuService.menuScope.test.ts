import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Menu scope resolution: the menu-scope ENDPOINT is the source of truth for
 * the outlet's POS id. The storefront document value is only a transitional
 * fallback while the endpoint is unavailable. A 404 (unlinked) or a 503 (down)
 * with no fallback shows an honest, retryable "not linked / try again" state
 * and never reads another outlet's products.
 */

const firestore = vi.hoisted(() => ({
  getDoc: vi.fn(),
  getDocs: vi.fn(),
  doc: vi.fn(),
  collection: vi.fn(),
  query: vi.fn(),
  where: vi.fn(),
  limit: vi.fn(),
  onSnapshot: vi.fn(),
}));
vi.mock("firebase/firestore", () => firestore);
vi.mock("@/core/config/firebase", () => ({ db: {} }));

const outlet = vi.hoisted(() => ({
  getMenuScope: vi.fn(),
}));
vi.mock("@/features/stores/services/outletConfigService", () => ({
  STORE_NOT_LINKED_CODE: "STORE_NOT_LINKED",
  outletConfigService: {
    getMenuScope: outlet.getMenuScope,
    getCheckoutConfig: vi.fn(async () => ({
      success: false,
      error: { code: "OUTLET_CONFIG_UNAVAILABLE", message: "down", retryable: true },
    })),
    resolveBranchId: vi.fn(async () => null),
    clearCache: vi.fn(),
  },
}));

import { menuService } from "./menuService";

let sequence = 0;
let legacyRestId: string | null;
let rows: Array<{ id: string; data: Record<string, unknown> }>;

const failure = (code: string, message: string, retryable: boolean) => ({
  success: false as const,
  error: { code, message, retryable },
});

beforeEach(() => {
  vi.clearAllMocks();
  sequence += 1;
  legacyRestId = null;
  rows = [];
  firestore.doc.mockImplementation((_db: unknown, collection: string, id: string) => ({
    collection,
    id,
  }));
  firestore.collection.mockImplementation((_db: unknown, name: string) => ({ collection: name }));
  firestore.where.mockImplementation((field: string, op: string, value: unknown) => ({
    field,
    op,
    value,
  }));
  firestore.query.mockImplementation((base: unknown, ...constraints: unknown[]) => ({
    ...(base as object),
    constraints,
  }));
  firestore.getDoc.mockImplementation(async (ref: { collection: string; id: string }) => ({
    exists: () => true,
    id: ref.id,
    data: () => (legacyRestId ? { petpoojaRestId: legacyRestId } : { name: "No link" }),
  }));
  firestore.getDocs.mockImplementation(
    async (query: { constraints: Array<{ field: string; value: unknown }> }) => {
      const owner = query.constraints.find((c) => c.field === "restId")?.value;
      const docs = rows
        .filter((row) => row.data.restId === owner)
        .map((row) => ({ id: row.id, data: () => row.data }));
      return { docs, forEach: (visit: (d: unknown) => void) => docs.forEach(visit) };
    },
  );
});

const productRow = (restId: string) => ({
  id: `p_${restId}`,
  data: { restId, name: "Burger", price: 100, categoryId: "burgers", inStock: true },
});

describe("menuService menu-scope resolution", () => {
  it("uses the endpoint restId (not the document) and caches it per store", async () => {
    const storeId = `scope-store-${sequence}`;
    legacyRestId = "legacy_rest";
    rows = [productRow("endpoint_rest"), productRow("legacy_rest")];
    outlet.getMenuScope.mockResolvedValue({ success: true, data: { restId: "endpoint_rest" } });

    const first = await menuService.listHomeCatalog(storeId);
    const second = await menuService.listHomeCatalog(storeId);

    expect(first.success).toBe(true);
    if (first.success) expect(first.data.products.map((p) => p.id)).toEqual(["p_endpoint_rest"]);
    expect(second.success).toBe(true);
    // One endpoint resolution for the session, however often the menu reads.
    expect(outlet.getMenuScope.mock.calls.filter(([id]) => id === storeId)).toHaveLength(1);
    // The endpoint answered, so the transitional document fallback was not read.
    const storeDocReads = firestore.getDoc.mock.calls.filter(
      ([ref]) => (ref as { collection: string }).collection === "stores",
    );
    expect(storeDocReads).toHaveLength(0);
  });

  it("shows an honest retry state on 404 STORE_NOT_LINKED with no fallback", async () => {
    const storeId = `scope-store-404-${sequence}`;
    outlet.getMenuScope.mockResolvedValue(
      failure("STORE_NOT_LINKED", "This store's menu isn't linked yet.", false),
    );

    const result = await menuService.listHomeCatalog(storeId);

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe("MENU_SCOPE_UNRESOLVED");
      expect(result.error.message).toContain("isn't linked yet");
      expect(result.error.message).toContain("try again");
      expect(result.error.retryable).toBe(true);
    }
    expect(firestore.getDocs).not.toHaveBeenCalled();
  });

  it("shows an honest retry state on 503 with no fallback", async () => {
    const storeId = `scope-store-503-${sequence}`;
    outlet.getMenuScope.mockResolvedValue(failure("OUTLET_CONFIG_UNAVAILABLE", "down", true));

    const result = await menuService.listHomeCatalog(storeId);

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.code).toBe("MENU_SCOPE_UNRESOLVED");
      expect(result.error.message).toContain("Couldn't confirm");
      expect(result.error.message).toContain("Please try again");
      expect(result.error.retryable).toBe(true);
    }
    expect(firestore.getDocs).not.toHaveBeenCalled();
  });

  it("falls back to the transitional document value while the endpoint is down", async () => {
    const storeId = `scope-store-fallback-${sequence}`;
    legacyRestId = "legacy_rest";
    rows = [productRow("legacy_rest")];
    outlet.getMenuScope.mockResolvedValue(failure("OUTLET_CONFIG_UNAVAILABLE", "down", true));

    const result = await menuService.listHomeCatalog(storeId);

    expect(result.success).toBe(true);
    if (result.success) expect(result.data.products.map((p) => p.id)).toEqual(["p_legacy_rest"]);
  });

  it("never session-caches the legacy fallback: a later endpoint answer wins", async () => {
    const storeId = `scope-store-retry-${sequence}`;
    legacyRestId = "restA";
    rows = [productRow("restA"), productRow("restB")];
    outlet.getMenuScope.mockResolvedValueOnce(failure("OUTLET_CONFIG_UNAVAILABLE", "down", true));

    const first = await menuService.listHomeCatalog(storeId);
    expect(first.success).toBe(true);
    if (first.success) expect(first.data.products.map((p) => p.id)).toEqual(["p_restA"]);

    // The endpoint recovers (and now links a DIFFERENT restId): the very next
    // call must consult it again instead of serving session-pinned restA.
    outlet.getMenuScope.mockResolvedValue({ success: true, data: { restId: "restB" } });
    const second = await menuService.listHomeCatalog(storeId);

    expect(second.success).toBe(true);
    if (second.success) expect(second.data.products.map((p) => p.id)).toEqual(["p_restB"]);
    expect(outlet.getMenuScope.mock.calls.filter(([id]) => id === storeId)).toHaveLength(2);
  });
});
