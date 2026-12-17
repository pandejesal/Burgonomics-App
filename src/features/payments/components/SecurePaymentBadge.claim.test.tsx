/**
 * The payment screen's reassurance strip must state a fact, not an absolute.
 *
 * "100% secure payments" is an unprovable claim (and, read literally, a
 * guarantee nobody can keep). The strip now names who secures the payment —
 * Razorpay — and keeps the honest body copy about card/UPI data never reaching
 * Burgonomics.
 *
 * W5-R1-F3: the TEST MODE banner must follow the key the modal ACTUALLY opens
 * with — the server-supplied `order.keyId` — not merely the build-time
 * `VITE_RAZORPAY_KEY_ID`. The build key is only the fallback before a gateway
 * order exists.
 *
 * @vitest-environment jsdom
 */
import * as React from "react";
import { act } from "react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const env = vi.hoisted(() => ({ razorpayKeyId: "rzp_live_test_key" as string | undefined }));

vi.mock("@/core/config/env", () => ({
  appConfig: {
    integrations: {
      get razorpayKeyId() {
        return env.razorpayKeyId;
      },
    },
  },
}));

import { SecurePaymentBadge } from "./SecurePaymentBadge";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  env.razorpayKeyId = "rzp_live_test_key";
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

async function render(props: { keyId?: string | null } = {}) {
  await act(async () => root.render(<SecurePaymentBadge {...props} />));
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

describe("SecurePaymentBadge TEST MODE follows the key actually in play (W5-R1-F3)", () => {
  it("hides the banner when the live build key is all there is", async () => {
    const text = await render();
    expect(text).not.toContain("TEST MODE");
  });

  it("shows TEST MODE for a server-supplied test key even on a live build key", async () => {
    const text = await render({ keyId: "rzp_test_server_key" });
    expect(text).toContain("TEST MODE");
    expect(text).toContain("Razorpay Staging / Test Mode");
  });

  it("hides TEST MODE for a server-supplied live key even on a test build key", async () => {
    env.razorpayKeyId = "rzp_test_build_key";
    // Before the order exists the build key still governs the banner.
    expect(await render()).toContain("TEST MODE");

    await act(async () => root.render(<SecurePaymentBadge keyId="rzp_live_server_key" />));
    await act(async () => {});
    expect(container.textContent).not.toContain("TEST MODE");
  });

  it("falls back to the build key when the server sent no key yet", async () => {
    env.razorpayKeyId = "rzp_test_build_key";
    expect(await render({ keyId: "" })).toContain("TEST MODE");
    expect(await render({ keyId: null })).toContain("TEST MODE");
  });

  it("treats a build with no key at all as test mode, never as live", async () => {
    env.razorpayKeyId = undefined;
    expect(await render()).toContain("TEST MODE");
  });

  it("is rendered by the payment route with the server-supplied order key", () => {
    const route = readFileSync(resolve(process.cwd(), "src/routes/payment.tsx"), "utf8");
    // The badge only tells the truth if the route hands it the key the modal
    // opens with, not just the build-time value.
    expect(route).toContain("<SecurePaymentBadge keyId={order?.keyId} />");
  });
});
