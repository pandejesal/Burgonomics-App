/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

// Edge cases beyond PaymentRecoveryPanel.test.tsx: a runtime reason outside
// the known set must not crash the money-at-risk surface, and blank/padded
// reference ids must not hide the surviving order reference after reload.

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/core/services/haptics", () => ({
  HapticService: {
    impact: vi.fn(async () => {}),
    selection: vi.fn(),
    notification: vi.fn(async () => {}),
  },
}));
vi.mock("@/core/services/audio", () => ({
  AudioService: { playClick: vi.fn(), playSuccess: vi.fn() },
}));

import { PaymentRecoveryPanel, type PaymentRecoveryPanelProps } from "./PaymentRecoveryPanel";
import type { RecoveryReason } from "@/features/payments/utils/paymentRecovery";

let root: Root | null = null;
let host: HTMLElement | null = null;

async function renderPanel(props: PaymentRecoveryPanelProps) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<PaymentRecoveryPanel {...props} />));
  return host;
}

afterEach(async () => {
  const mountedRoot = root;
  if (mountedRoot) await act(async () => mountedRoot.unmount());
  root = null;
  host = null;
  document.body.innerHTML = "";
});

const handlers = { onContactSupport: vi.fn(), onCheckOrders: vi.fn() };

describe("PaymentRecoveryPanel edge cases", () => {
  it.each(["SERVICE_UNAVAILABLE", "", undefined, null])(
    "unknown reason %j falls back to sync-pending copy instead of crashing",
    async (bogus) => {
      await renderPanel({
        reason: bogus as unknown as RecoveryReason,
        paymentId: "pay_edge_1",
        orderId: null,
        ...handlers,
      });
      const text = host!.textContent ?? "";
      expect(text).toContain("Payment not confirmed yet");
      expect(text).toContain("Do not pay again");
      expect(text).toContain("pay_edge_1");
      expect(
        host!.querySelector('[data-recovery-reason="PAYMENT_SYNC_PENDING"]'),
      ).not.toBeNull();
    },
  );

  it("whitespace-only payment id falls back to the trimmed order reference", async () => {
    await renderPanel({
      reason: "PAYMENT_SYNC_PENDING",
      paymentId: "   ",
      orderId: "  order_rzp_reloaded  ",
      ...handlers,
    });
    const text = host!.textContent ?? "";
    expect(text).toContain("Order reference");
    expect(text).toContain("order_rzp_reloaded");
    expect(text).not.toMatch(/Payment ID\s*Order reference/);
  });

  it("padded payment id is trimmed to the exact gateway id", async () => {
    await renderPanel({
      reason: "TRANSFER_IN_PROGRESS",
      paymentId: "  pay_trimmed_9  ",
      orderId: "order_should_not_show",
      ...handlers,
    });
    const text = host!.textContent ?? "";
    expect(text).toContain("Payment ID");
    expect(text).toContain("pay_trimmed_9");
    expect(text).not.toContain("order_should_not_show");
    expect(text).not.toContain("  pay_trimmed_9  ");
  });

  it("whitespace-only ids render no reference line at all", async () => {
    await renderPanel({
      reason: "PAYMENT_SYNC_PENDING",
      paymentId: "  ",
      orderId: "",
      ...handlers,
    });
    const text = host!.textContent ?? "";
    expect(text).not.toContain("Payment ID");
    expect(text).not.toContain("Order reference");
    expect(text).toContain("Do not pay again");
  });
});
