/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const repo = vi.hoisted(() => ({ getOrder: vi.fn(), submitRating: vi.fn() }));

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
  createFileRoute: () => (options: Record<string, unknown>) => ({
    ...options,
    options,
    useParams: () => ({ orderId: "ord_1" }),
  }),
}));

vi.mock("@/features/auth/components/ProtectedRoute", () => ({
  ProtectedRoute: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock("@/shared/layouts/AppShell", () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock("@/features/orders/repositories/OrderRepository", () => ({
  orderRepository: repo,
}));

import { configureAuthUidSource, scopedStorageKey } from "@/features/auth/utils/scopedPersistence";

const { Route } = await import("./rate-order.$orderId");
const Page = (Route as unknown as { component: React.ComponentType }).component;
type OrderStatus = { code: string; label: string; kind: string; terminal: boolean };
const makeOrder = (status: OrderStatus) =>
  ({
    id: "ord_1",
    shortCode: "BG1234",
    status,
    fulfillment: "delivery",
    store: { id: "s1", name: "Burgonomics Satellite", address: "Ahmedabad" },
    items: [{ name: "Big Bang Burger", quantity: 1, unitPrice: 299 }],
    placedAt: new Date().toISOString(),
    payment: { method: "cod", status: "paid", label: "Cash" },
    totals: { grandTotal: 299 },
  }) as never;

const DELIVERED: OrderStatus = {
  code: "DELIVERED",
  label: "Delivered",
  kind: "completed",
  terminal: true,
};
const PLACED: OrderStatus = {
  code: "PLACED",
  label: "Order placed",
  kind: "upcoming",
  terminal: false,
};

let roots: Root[] = [];
async function mount() {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => root.render(<Page />));
  await act(async () => {});
  return host;
}
const star = (host: HTMLElement, n: number) =>
  host.querySelector<HTMLButtonElement>(`button[aria-label="${n} star${n === 1 ? "" : "s"}"]`)!;
const submitBtn = (host: HTMLElement) =>
  Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes("Submit rating"));

beforeEach(() => {
  repo.getOrder.mockReset().mockResolvedValue({ success: true, data: makeOrder(DELIVERED) });
  repo.submitRating.mockReset();
  localStorage.clear();
  Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
});
afterEach(async () => {
  for (const r of roots) await act(async () => r.unmount());
  roots = [];
  document.body.innerHTML = "";
  localStorage.clear();
  configureAuthUidSource({ getUid: () => null, subscribe: () => () => {} });
});

describe("rate-order route — edge cases", () => {
  it("blocks rating an order that is not delivered yet (no form, no submit)", async () => {
    repo.getOrder.mockResolvedValue({ success: true, data: makeOrder(PLACED) });
    const host = await mount();
    expect(host.textContent).toMatch(/after it's delivered/i);
    expect(host.querySelector('[role="radiogroup"]')).toBeNull();
    expect(submitBtn(host)).toBeUndefined();
    expect(repo.submitRating).not.toHaveBeenCalled();
  });

  it("sends only one request on a same-frame double submit", async () => {
    let resolveSubmit!: (v: unknown) => void;
    repo.submitRating.mockImplementation(() => new Promise((r) => void (resolveSubmit = r)));
    const host = await mount();
    await act(async () => star(host, 5).click());
    const btn = submitBtn(host)!;
    await act(async () => {
      btn.click();
      btn.click();
    });
    expect(repo.submitRating).toHaveBeenCalledTimes(1);
    await act(async () => resolveSubmit({ success: true, data: { ok: true } }));
    await act(async () => {});
    expect(host.textContent).toContain("sent to the store");
    expect(JSON.parse(localStorage.getItem("burgonomics.ratings.ord_1") ?? "null")).toMatchObject({
      stars: 5,
      sent: true,
    });
  });

  it("treats a server ALREADY_RATED refusal as terminal (form gone, remembered)", async () => {
    repo.submitRating.mockResolvedValue({
      success: false,
      error: { code: "ALREADY_RATED", message: "This order was already rated.", retryable: false },
    });
    const host = await mount();
    await act(async () => star(host, 4).click());
    await act(async () => submitBtn(host)!.click());
    await act(async () => {});
    expect(host.textContent).toMatch(/already rated/i);
    expect(host.textContent).not.toContain("sent to the store");
    expect(submitBtn(host)).toBeUndefined();
    // F3: the terminal marker is persisted without the local stars — a refusal
    // is not a rating we sent.
    const saved = JSON.parse(localStorage.getItem("burgonomics.ratings.ord_1") ?? "null");
    expect(saved).toMatchObject({ alreadyRated: true, sent: true, stars: null, tags: [] });
  });

  it("reloads an already-rated order from the terminal marker without stars", async () => {
    localStorage.setItem(
      "burgonomics.ratings.ord_1",
      JSON.stringify({ alreadyRated: true, sent: true, stars: null, tags: [] }),
    );
    const host = await mount();
    expect(host.textContent).toMatch(/already rated/i);
    expect(host.textContent).not.toContain("sent to the store");
    expect(submitBtn(host)).toBeUndefined();
    expect(repo.submitRating).not.toHaveBeenCalled();
  });

  it("offline: makes no request, claims no success, keeps the draft", async () => {
    Object.defineProperty(navigator, "onLine", { value: false, configurable: true });
    const host = await mount();
    await act(async () => star(host, 3).click());
    await act(async () => submitBtn(host)!.click());
    await act(async () => {});
    expect(repo.submitRating).not.toHaveBeenCalled();
    expect(host.textContent).toMatch(/offline/i);
    expect(host.textContent).not.toContain("sent to the store");
    expect(submitBtn(host)).toBeDefined();
    expect(JSON.parse(localStorage.getItem("burgonomics.ratings.ord_1") ?? "null")).toMatchObject({
      stars: 3,
      sent: false,
    });
  });

  it("shows already-rated from cache without a form or API call", async () => {
    localStorage.setItem(
      "burgonomics.ratings.ord_1",
      JSON.stringify({ stars: 4, tags: [], sent: true }),
    );
    const host = await mount();
    expect(host.textContent).toContain("sent to the store");
    expect(submitBtn(host)).toBeUndefined();
    expect(repo.submitRating).not.toHaveBeenCalled();
  });

  it("a11y: radiogroup with roving tabindex; ArrowRight moves selection and focus", async () => {
    const host = await mount();
    const group = host.querySelector('[role="radiogroup"]')!;
    expect(star(host, 1).getAttribute("tabindex")).toBe("0");
    expect(star(host, 2).getAttribute("tabindex")).toBe("-1");
    await act(async () => star(host, 4).click());
    expect(star(host, 4).getAttribute("aria-checked")).toBe("true");
    await act(async () => {
      group.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(star(host, 5).getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(star(host, 5));
  });

  it("groups the rating tags so their label is announced", async () => {
    const host = await mount();
    const group = host.querySelector('[role="group"][aria-label="Rating tags (optional)"]');
    expect(group).toBeTruthy();
  });

  it("stores the rating under a uid-scoped key, never the device-global one", async () => {
    configureAuthUidSource({ getUid: () => "uid_rater", subscribe: () => () => {} });
    repo.submitRating.mockResolvedValue({ success: true, data: { ok: true } });
    const host = await mount();
    await act(async () => star(host, 5).click());
    await act(async () => submitBtn(host)!.click());
    await act(async () => {});

    const scoped = scopedStorageKey("burgonomics.ratings.ord_1", "uid_rater");
    expect(JSON.parse(localStorage.getItem(scoped) ?? "null")).toMatchObject({
      stars: 5,
      sent: true,
    });
    // Another account on the same device must not read it.
    expect(localStorage.getItem("burgonomics.ratings.ord_1")).toBeNull();
  });
});
