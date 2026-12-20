/** @vitest-environment jsdom */
/**
 * Regression (R1-F1): EtaRow must ignore non-finite ETA values instead of
 * rendering "~NaN min" / "~Infinity min".
 */
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { byId } = vi.hoisted(() => ({ byId: vi.fn() }));
vi.mock("@/features/stores/services/storesService", () => ({ storesService: { byId } }));

const { FulfillmentPanel } = await import("./FulfillmentPanel");
import type { Order } from "@/features/orders/models";

const order = {
  id: "ord_eta_row",
  shortCode: "BG-ETA1",
  status: { code: "PREPARING", label: "Preparing", kind: "in_progress", terminal: false },
  fulfillment: "delivery",
  store: {
    id: "store_1",
    name: "Burgonomics",
    address: "Ahmedabad",
    phone: "+919812345678",
  },
  items: [{ name: "Hero Burger", quantity: 1, unitPrice: 249 }],
  totals: { subtotal: 249, taxes: 12, deliveryFee: 0, grandTotal: 261 },
  payment: { method: "online", label: "Paid Online", status: "paid" },
  placedAt: new Date(Date.now() - 120_000).toISOString(),
} as unknown as Order;

async function mount(element: React.ReactElement) {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(element));
  return { host, root };
}

beforeEach(() => {
  byId.mockReset();
  byId.mockResolvedValue({ success: true, data: null });
});
afterEach(() => {
  document.body.innerHTML = "";
});

describe("FulfillmentPanel EtaRow non-finite guard", () => {
  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "renders no ETA row for non-finite %s",
    async (etaMinutes) => {
      const { host, root } = await mount(
        <FulfillmentPanel order={order} etaMinutes={etaMinutes} />,
      );
      expect(host.textContent).not.toContain("~NaN min");
      expect(host.textContent).not.toContain("Infinity");
      expect(host.textContent).not.toContain("Estimated delivery");
      await act(async () => root.unmount());
    },
  );

  it("still renders a finite ETA", async () => {
    const { host, root } = await mount(<FulfillmentPanel order={order} etaMinutes={25} />);
    expect(host.textContent).toContain("Estimated delivery");
    expect(host.textContent).toContain("~25 min");
    await act(async () => root.unmount());
  });
});
