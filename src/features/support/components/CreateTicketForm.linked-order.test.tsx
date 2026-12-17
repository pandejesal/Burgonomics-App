/** @vitest-environment jsdom */
/**
 * W6-R1-F5 — a deep-linked `?orderId=` must stay visible and clearable even
 * when the order list has not loaded (or is empty). The selector used to be
 * gated on `orders.length > 0`, so the support form silently kept a link the
 * customer could neither see nor remove.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { CreateTicketForm } from "./CreateTicketForm";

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

const renderForm = async (props: { preselectedOrderId?: string }) => {
  await act(async () => {
    root.render(
      <CreateTicketForm
        orders={[]}
        preselectedOrderId={props.preselectedOrderId}
        onSubmit={vi.fn()}
      />,
    );
  });
};

describe("CreateTicketForm related-order selector", () => {
  it("shows a deep-linked order with no loaded orders, and can clear it", async () => {
    await renderForm({ preselectedOrderId: "ord_deadbeef99" });

    const select = container.querySelector<HTMLSelectElement>("#support-related-order");
    expect(select, "the linked order must be visible").not.toBeNull();
    expect(select!.value).toBe("ord_deadbeef99");
    const option = Array.from(select!.options).find((o) => o.value === "ord_deadbeef99");
    expect(option?.textContent).toContain("BEEF99");

    // "Not linked to an order" stays available, so the link is removable.
    expect(Array.from(select!.options).some((o) => o.value === "")).toBe(true);
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLSelectElement.prototype,
        "value",
      )!.set!;
      setter.call(select, "");
      select!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(select!.value).toBe("");
  });

  it("still hides the selector when there is no deep link and no order list", async () => {
    await renderForm({});

    expect(container.querySelector("#support-related-order")).toBeNull();
  });
});
