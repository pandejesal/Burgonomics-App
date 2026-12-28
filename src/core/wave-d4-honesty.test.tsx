/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  getDoc: vi.fn(),
  getBanners: vi.fn(),
  getCategories: vi.fn(),
  listHomeCatalog: vi.fn(),
  getFeaturedOffers: vi.fn(),
  getRecommendations: vi.fn(),
  fetchImpl: vi.fn(),
  authUser: { uid: "u1" } as {
    uid: string;
    getIdToken?: (force?: boolean) => Promise<string>;
  } | null,
}));

vi.mock("@/core/config/firebase", () => ({
  auth: {
    get currentUser() {
      return mocks.authUser;
    },
    onAuthStateChanged: (cb: (u: unknown) => void) => {
      cb(mocks.authUser);
      return () => undefined;
    },
  },
  db: { kind: "db" },
  getAppCheckToken: async () => null,
}));

vi.mock("firebase/firestore", () => ({
  doc: (_db: unknown, col: string, id: string) => ({ col, id }),
  getDoc: (ref: unknown) => mocks.getDoc(ref),
}));

vi.mock("@/core/config/functionsBase", () => ({
  functionsApiRoot: () => "https://example.test/api",
  FunctionsBaseNotConfiguredError: class extends Error {},
}));

vi.mock("@/features/menu/services/menuService", () => ({
  menuService: {
    listHomeCatalog: (...args: unknown[]) => mocks.listHomeCatalog(...args),
  },
}));

vi.mock("@/core/services/firebase/firestoreService", () => ({
  firestoreService: {
    getBanners: (...args: unknown[]) => mocks.getBanners(...args),
    getCategories: (...args: unknown[]) => mocks.getCategories(...args),
    getFeaturedOffers: (...args: unknown[]) => mocks.getFeaturedOffers(...args),
    getRecommendations: (...args: unknown[]) => mocks.getRecommendations(...args),
  },
}));

vi.mock("@/features/stores/state/storeStore", () => ({
  useStoreSelection: Object.assign(
    (sel: (s: { stores: unknown[] }) => unknown) => sel({ stores: [] }),
    {
      getState: () => ({ stores: [] }),
    },
  ),
}));

vi.mock("@/features/auth/state/authStore", () => ({
  useAuthStore: {
    getState: () => ({ user: mocks.authUser ? { id: mocks.authUser.uid } : null }),
  },
}));

import { profileService } from "@/features/profile/services/profileService";
import { homeService } from "@/features/home/services/homeService";
import { offersService } from "@/features/offers/services/offersService";
import { usePorterLiveTracking } from "@/features/tracking/hooks/usePorterLiveTracking";
import { useAppConfig } from "@/core/state/appConfigStore";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.authUser = { uid: "u1", getIdToken: async () => "tok" };
  useAppConfig.setState({
    isOnline: true,
    connectionStatusKnown: true,
    browserOnlineEvidence: true,
    lastConfirmedOnline: true,
  });
  vi.stubGlobal("fetch", mocks.fetchImpl);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Wave D4 honesty regressions (Customer)", () => {
  it("profileService.me returns PROFILE_ACCESS_DENIED on permission-denied instead of ok(null)", async () => {
    mocks.getDoc.mockRejectedValue(
      Object.assign(new Error("denied"), { code: "permission-denied" }),
    );
    const res = await profileService.me();
    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.error.code).toBe("PROFILE_ACCESS_DENIED");
      expect(res.error.retryable).toBe(false);
    }
  });

  it("profileService.me returns retryable PROFILE_READ_FAILED on offline/network errors", async () => {
    mocks.getDoc.mockRejectedValue(Object.assign(new Error("offline"), { code: "unavailable" }));
    const res = await profileService.me();
    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.error.code).toBe("PROFILE_READ_FAILED");
      expect(res.error.retryable).toBe(true);
    }
  });

  it("homeService.getHome marks degradedSections when banners or categories fail, omitting on clean load", async () => {
    mocks.listHomeCatalog.mockResolvedValue({
      success: true,
      data: {
        products: [],
        categories: [{ id: "c1", name: "Burgers", imageUrl: "" }],
      },
    });
    mocks.getFeaturedOffers.mockResolvedValue([]);
    mocks.getRecommendations.mockResolvedValue([]);

    mocks.getBanners.mockResolvedValue([]);
    mocks.getCategories.mockResolvedValue([]);
    const clean = await homeService.getHome("str_1");
    expect(clean.success).toBe(true);
    if (clean.success) expect(clean.data.degradedSections).toBeUndefined();

    mocks.getBanners.mockRejectedValue(new Error("permission-denied"));
    mocks.getCategories.mockRejectedValue(new Error("unavailable"));
    const degraded = await homeService.getHome("str_1");
    expect(degraded.success).toBe(true);
    if (degraded.success) {
      expect(degraded.data.degradedSections).toEqual(["banners", "categories"]);
    }
  });

  it("offersService.list rejects malformed or empty HTTP 200 bodies instead of returning []", async () => {
    for (const body of ["", "<html>captive portal</html>", "{}", '{"coupons":"nope"}']) {
      mocks.fetchImpl.mockResolvedValueOnce(
        new Response(body, { status: 200, headers: { "Content-Type": "application/json" } }),
      );
      const res = await offersService.list({ storeId: "str_1" });
      expect(res.success).toBe(false);
      if (!res.success) {
        expect(res.error.code).toBe("OFFERS_UNAVAILABLE");
        expect(res.error.retryable).toBe(true);
      }
    }
  });

  it("usePorterLiveTracking reports isReconnecting=true when app is already offline at mount", async () => {
    useAppConfig.setState({
      isOnline: false,
      connectionStatusKnown: true,
      browserOnlineEvidence: false,
      lastConfirmedOnline: false,
    });
    let captured: boolean | null = null;
    function Probe() {
      const s = usePorterLiveTracking(null);
      captured = s.isReconnecting;
      return null;
    }
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    await act(async () => {
      root.render(<Probe />);
    });
    expect(captured).toBe(true);
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });
});
