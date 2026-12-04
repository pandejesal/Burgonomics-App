/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const transport = vi.hoisted(() => ({ post: vi.fn() }));

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
  Link: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
}));

vi.mock("../hooks/useReorderItems", () => ({
  useReorderItems: () => ({
    reorder: vi.fn(),
    isReordering: false,
    outOfStockModal: { isOpen: false },
    confirmReorderRemaining: vi.fn(),
    dismissOutOfStockModal: vi.fn(),
  }),
}));

vi.mock("./InvoiceDownloadButton", () => ({
  InvoiceDownloadButton: () => null,
}));

vi.mock("@/core/network/httpClient", () => ({ httpClient: { post: transport.post } }));

const { OrderHistoryCard } = await import("./OrderHistoryCard");
import type { Order } from "../models";

const RATE_URL = "http://localhost:5001/test-project/us-central1/api/orders/rate";

const makeOrder = (): Order =>
  ({
    id: "ord_1",
    shortCode: "BG1234",
    status: { code: "DELIVERED", label: "Delivered", kind: "completed", terminal: true },
    fulfillment: "delivery",
    store: { name: "Burgonomics Satellite" },
    placedAt: new Date().toISOString(),
    totals: { grandTotal: 299 },
    items: [{ name: "Big Bang Burger", quantity: 1, unitPrice: 299 }],
    payment: { method: "cod" },
  }) as unknown as Order;

const RATING_KEY = "burgonomics.ratings.ord_1";

async function mount(order: Order = makeOrder()) {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<OrderHistoryCard order={order} />));
  return { host, root };
}

function starButton(host: HTMLElement, stars: number): HTMLButtonElement {
  const button = host.querySelector<HTMLButtonElement>(
    `button[aria-label="Rate ${stars} out of 5"]`,
  );
  if (!button) throw new Error(`Star button ${stars} not found`);
  return button;
}

function submitButton(host: HTMLElement): HTMLButtonElement | null {
  return (
    Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Submit Review"),
    ) ?? null
  );
}

beforeEach(() => {
  transport.post.mockReset();
  localStorage.clear();
});

afterEach(() => {
  document.body.innerHTML = "";
  localStorage.clear();
});

describe("OrderHistoryCard — server-backed ratings (POST /orders/rate)", () => {
  it("posts the exact rating payload and shows the rating was sent to the store", async () => {
    transport.post.mockResolvedValue({ data: { ok: true, rating: { stars: 5 } } });
    const { host, root } = await mount();

    await act(async () => starButton(host, 5).click());
    const submit = submitButton(host);
    expect(submit).not.toBeNull();
    await act(async () => submit!.click());
    await act(async () => {});

    expect(transport.post).toHaveBeenCalledTimes(1);
    expect(transport.post).toHaveBeenCalledWith(
      RATE_URL,
      { orderId: "ord_1", stars: 5, tags: [] },
      expect.objectContaining({ retry: { attempts: 1, backoffMs: 400 } }),
    );
    expect(host.textContent).toContain("sent to the store");
    expect(host.textContent).not.toContain("saved on this device");
    expect(JSON.parse(localStorage.getItem(RATING_KEY) ?? "null")).toMatchObject({
      stars: 5,
      tags: [],
    });
    await act(async () => root.unmount());
  });

  it("keeps the form and shows an honest error when the API fails (500)", async () => {
    transport.post.mockRejectedValue({ status: 500, response: { data: {} } });
    const { host, root } = await mount();

    await act(async () => starButton(host, 4).click());
    const submit = submitButton(host);
    expect(submit).not.toBeNull();
    await act(async () => submit!.click());
    await act(async () => {});

    // No fake success: the form stays so the customer can retry.
    expect(host.textContent).not.toContain("sent to the store");
    expect(host.textContent).not.toContain("saved on this device");
    expect(host.textContent).toMatch(/couldn't send your rating/i);
    expect(submitButton(host)).not.toBeNull();
    expect(localStorage.getItem(RATING_KEY)).toBeNull();
    await act(async () => root.unmount());
  });

  it("says the order was already rated on a 409 conflict", async () => {
    transport.post.mockRejectedValue({
      status: 409,
      response: { data: { code: "RATE_NOT_ELIGIBLE" } },
    });
    const { host, root } = await mount();

    await act(async () => starButton(host, 3).click());
    await act(async () => submitButton(host)!.click());
    await act(async () => {});

    expect(host.textContent).toMatch(/already rated/i);
    expect(host.textContent).not.toContain("sent to the store");
    expect(submitButton(host)).not.toBeNull();
    await act(async () => root.unmount());
  });

  it("sends only one request on a double submit", async () => {
    let resolvePost!: (value: unknown) => void;
    transport.post.mockImplementation(() => new Promise((resolve) => void (resolvePost = resolve)));
    const { host, root } = await mount();

    await act(async () => starButton(host, 5).click());
    const submit = submitButton(host);
    expect(submit).not.toBeNull();
    expect(submit!.disabled).toBe(false);
    await act(async () => {
      submit!.click();
      submit!.click();
    });
    expect(transport.post).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolvePost({ data: { ok: true } });
    });
    await act(async () => {});
    expect(host.textContent).toContain("sent to the store");
    await act(async () => root.unmount());
  });

  it("still preselects a cached rating without calling the API", async () => {
    localStorage.setItem(RATING_KEY, JSON.stringify({ stars: 4, tags: ["Fast Delivery"] }));
    const { host, root } = await mount();

    expect(transport.post).not.toHaveBeenCalled();
    // An unsent cache entry is a draft, not proof: the form opens with the
    // saved stars/tags preselected instead of claiming the store got it.
    expect(starButton(host, 4).getAttribute("aria-pressed")).toBe("true");
    expect(
      Array.from(host.querySelectorAll("button")).some(
        (b) => b.textContent === "Fast Delivery" && b.getAttribute("aria-pressed") === "true",
      ),
    ).toBe(true);
    expect(submitButton(host)).not.toBeNull();
    expect(host.textContent).not.toContain("sent to the store");
    await act(async () => root.unmount());
  });

  it("shows the sent copy for a server-confirmed cache entry without calling the API", async () => {
    localStorage.setItem(
      RATING_KEY,
      JSON.stringify({ stars: 4, tags: ["Fast Delivery"], sent: true }),
    );
    const { host, root } = await mount();

    expect(transport.post).not.toHaveBeenCalled();
    expect(host.textContent).toContain("sent to the store");
    expect(submitButton(host)).toBeNull();
    await act(async () => root.unmount());
  });
});
