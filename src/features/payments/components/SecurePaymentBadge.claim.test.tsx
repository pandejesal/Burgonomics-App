/**
 * The payment screen's reassurance strip must state a fact, not an absolute.
 *
 * "100% secure payments" is an unprovable claim (and, read literally, a
 * guarantee nobody can keep). The strip now names who secures the payment —
 * Razorpay — and keeps the honest body copy about card/UPI data never reaching
 * Burgonomics.
 *
 * @vitest-environment jsdom
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/core/config/env", () => ({
  appConfig: { integrations: { razorpayKeyId: "rzp_live_test_key" } },
}));

import { SecurePaymentBadge } from "./SecurePaymentBadge";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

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

async function render() {
  await act(async () => root.render(<SecurePaymentBadge />));
  await act(async () => {});
  return container.textContent ?? "";
}

describe("SecurePaymentBadge claim", () => {
  it("names Razorpay instead of claiming payments are 100% secure", async () => {
    const text = await render();

    expect(text).toContain("Payments secured by Razorpay");
    expect(text).not.toContain("100% secure");
    expect(text).not.toMatch(/100%\s*secure/i);
  });

  it("keeps the factual body about card, UPI and bank data", async () => {
    const text = await render();

    expect(text).toContain("Payments are processed by Razorpay.");
    expect(text).toContain("never stores your card, UPI or bank details");
  });
});
