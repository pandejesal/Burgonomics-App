/** @vitest-environment jsdom */
/**
 * W22-R1-F01 — the order picker used to read `o.status?.label || o.status?.code`
 * straight off persisted cache rows (which keep the raw status), so a flat
 * legacy status string like "DELIVERED" rendered an empty "()". Rows are now
 * normalized with resolveOrderStatus and show the resolved label.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { CreateTicketForm } from "./CreateTicketForm";
import type { Order } from "@/features/orders";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

const buildOrder = (id: string, overrides: Record<string, unknown>): Order =>
  ({
    id,
    shortCode: "BG-0001",
    store: { id: "s1", name: "Burgonomics" },
    ...overrides,
  }) as unknown as Order;

const renderForm = async (orders: Order[]) => {
  await act(async () => {
    root.render(<CreateTicketForm orders={orders} onSubmit={vi.fn()} />);
  });
};

const optionText = (value: string): string => {
  const select = container.querySelector<HTMLSelectElement>("#support-related-order");
  expect(select, "order picker must render when orders exist").not.toBeNull();
  const option = Array.from(select!.options).find((o) => o.value === value);
  expect(option, `option ${value} must exist`).toBeTruthy();
  return option!.textContent ?? "";
};

describe("CreateTicketForm order picker status labels", () => {
  it("labels a flat legacy status string instead of rendering an empty ()", async () => {
    await renderForm([buildOrder("ord_delivered", { status: "DELIVERED" })]);
    const text = optionText("ord_delivered");
    expect(text).toContain("(Delivered)");
    expect(text).not.toContain("()");
  });

  it("falls back to the unknown label for an unrecognized code", async () => {
    await renderForm([buildOrder("ord_unknown", { status: "SOME_NEW_CODE" })]);
    const text = optionText("ord_unknown");
    expect(text).toContain("(Update in progress)");
    expect(text).not.toContain("()");
  });

  it("keeps a complete status meta object's own label", async () => {
    await renderForm([
      buildOrder("ord_meta", {
        status: {
          code: "PREPARING",
          label: "Kitchen is on it",
          kind: "in_progress",
          terminal: false,
        },
      }),
    ]);
    const text = optionText("ord_meta");
    expect(text).toContain("(Kitchen is on it)");
    expect(text).not.toContain("()");
  });
});
