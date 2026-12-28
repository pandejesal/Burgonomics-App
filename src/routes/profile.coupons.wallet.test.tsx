/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@tanstack/react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-router")>();
  return {
    ...actual,
    createFileRoute: (path: string) => (opts: Record<string, unknown>) => ({
      ...opts,
      options: opts,
      _$path: path,
    }),
    Link: ({ to, children }: { to: string; children: React.ReactNode }) => (
      <a href={to}>{children}</a>
    ),
  };
});
vi.mock("@/features/auth/components/ProtectedRoute", () => ({
  ProtectedRoute: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock("@/shared/layouts/AppShell", () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

const state = vi.hoisted(() => ({
  offers: [] as Array<Record<string, unknown>>,
  status: "ready" as string,
  failure: null as null | {
    code: string;
    message: string;
    retryable: boolean;
    requiresAuth: boolean;
  },
}));
vi.mock("@/features/offers/state/offersStore", () => ({
  useOffersStore: (sel: (s: unknown) => unknown) =>
    sel({
      status: state.status,
      offers: state.offers,
      failure: state.failure,
      error: state.failure?.message ?? null,
      load: vi.fn(async () => undefined),
    }),
}));
vi.mock("@/features/stores/state/storeStore", () => ({
  useStoreSelection: (sel: (s: unknown) => unknown) =>
    sel({ activeStore: { id: "s1" }, fulfillment: undefined }),
}));
vi.mock("@/features/cart/state/cartStore", () => ({
  useCartStore: (sel: (s: unknown) => unknown) => sel({ promo: null }),
}));

import { Route, classifyCoupon } from "./profile.coupons";
import type { Offer } from "@/features/offers/models";

const Page = Route.options.component as () => React.ReactElement;

const make = (over: Partial<Offer>): Offer => ({
  id: "o1",
  type: "coupon",
  title: "Deal",
  description: "Save",
  code: "SAVE10",
  automatic: false,
  discount: { mode: "flat", label: "₹10 off", value: 10 },
  eligibility: {},
  status: "active",
  ...over,
});

let container: HTMLDivElement;
let root: Root;
const render = async () => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(<Page />);
  });
};
beforeEach(() => {
  state.offers = [];
  state.status = "ready";
  state.failure = null;
});
afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  vi.restoreAllMocks();
});

describe("classifyCoupon", () => {
  const now = Date.parse("2026-12-13T00:00:00Z");
  it("expired-by-date even when status says active", () => {
    expect(classifyCoupon(make({ expiresAt: "2026-12-12T00:00:00Z" }), now).cls).toBe("expired");
  });
  it("exhausted is used; zero-value and blank code are unavailable", () => {
    expect(classifyCoupon(make({ status: "exhausted" }), now).cls).toBe("used");
    expect(classifyCoupon(make({ discount: { mode: "flat", label: "", value: 0 } }), now).cls).toBe(
      "unavailable",
    );
    expect(classifyCoupon(make({ code: "  " }), now).cls).toBe("unavailable");
  });
});

describe("coupon wallet render + copy", () => {
  it("disables copy for expired, enables for available, announces copy", async () => {
    state.offers = [
      make({ id: "a", code: "GOOD10" }),
      make({ id: "b", code: "OLD10", status: "expired", title: "Old deal" }),
    ] as never;
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    await render();
    const good = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Copy coupon code GOOD10"]',
    );
    const old = container.querySelector<HTMLButtonElement>(
      'button[aria-label^="Coupon OLD10 unavailable"]',
    );
    expect(good?.disabled).toBe(false);
    expect(old?.disabled).toBe(true);
    await act(async () => {
      good?.click();
    });
    expect(writeText).toHaveBeenCalledWith("GOOD10");
    expect(container.querySelector("[aria-live]")?.textContent).toContain("GOOD10 copied");
  });

  it("clipboard failure announces the code inline instead of silent success", async () => {
    state.offers = [make({ code: "FALLBACK1" })] as never;
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: vi.fn(async () => {
          throw new Error("denied");
        }),
      },
      configurable: true,
    });
    await render();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Copy coupon code FALLBACK1"]')
        ?.click();
    });
    expect(container.querySelector("[aria-live]")?.textContent).toContain("the code is FALLBACK1");
  });

  it("empty wallet shows honest empty state with offers link", async () => {
    await render();
    expect(container.textContent).toContain("No coupons yet");
    expect(container.querySelector('a[href="/offers"]')).toBeTruthy();
  });

  it("shows sign-in prompt (no retry) when coupons fail with requiresAuth", async () => {
    state.status = "error";
    state.failure = {
      code: "AUTH_REQUIRED",
      message: "Your session expired. Please sign in again to use offers.",
      retryable: false,
      requiresAuth: true,
    };
    await render();
    expect(container.textContent).toContain("Sign in to see your coupons");
    expect(
      container.querySelector('a[href="/auth/login?redirect=%2Fprofile%2Fcoupons"]'),
    ).toBeTruthy();
    expect(container.textContent).not.toContain("Try again");
  });

  it("hides Try again when failure is non-retryable", async () => {
    state.status = "error";
    state.failure = {
      code: "OFFERS_NOT_CONFIGURED",
      message: "Offers aren't available on this build.",
      retryable: false,
      requiresAuth: false,
    };
    await render();
    expect(container.textContent).toContain("Offers aren't available on this build.");
    expect(container.textContent).not.toContain("Try again");
  });
});
