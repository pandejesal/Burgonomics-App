/** @vitest-environment jsdom */
/**
 * Rehydrated promo revalidation: a 503 coupon-authority outage
 * (COUPON_USAGE_UNAVAILABLE, retryable) must NEVER delete the coupon, and NO
 * retryable error may remove a coupon even when its code is in the death list.
 */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  applyPromo: vi.fn(),
  removePromo: vi.fn(async () => ({ success: true as const, data: undefined })),
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children?: React.ReactNode }) => <span>{children}</span>,
}));
vi.mock("@/features/cart/repositories/CartRepository", () => ({
  cartRepository: {
    applyPromo: mocks.applyPromo,
    removePromo: mocks.removePromo,
  },
}));

import { PromoInput, promoRevalidationOutcome } from "./PromoInput";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const applied = {
  offerId: "SAVE10",
  code: "SAVE10",
  description: "Save ₹50",
  discount: 50,
};

let root: Root | null = null;
let host: HTMLDivElement | null = null;

const mount = async (onChanged: () => void) => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<PromoInput applied={applied} onChanged={onChanged} />));
  await act(async () => {});
};

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  host = null;
  document.body.innerHTML = "";
  mocks.applyPromo.mockReset();
  mocks.removePromo.mockClear();
});

describe("promoRevalidationOutcome keep/remove precedence", () => {
  it("keeps on COUPON_USAGE_UNAVAILABLE (503, retryable) without saying it was removed", () => {
    const outcome = promoRevalidationOutcome("SAVE10", {
      code: "COUPON_USAGE_UNAVAILABLE",
      retryable: true,
    });
    expect(outcome.action).toBe("keep");
    expect(outcome.message).not.toMatch(/no longer valid|removed/i);
  });

  it("keeps on ANY retryable error even when its code is in the death list", () => {
    expect(
      promoRevalidationOutcome("SAVE10", { code: "COUPON_EXPIRED", retryable: true }).action,
    ).toBe("keep");
    expect(
      promoRevalidationOutcome("SAVE10", {
        code: "COUPON_PER_CUSTOMER_LIMIT",
        retryable: true,
      }).action,
    ).toBe("keep");
  });

  it("still removes on a non-retryable definitive death code", () => {
    const outcome = promoRevalidationOutcome("SAVE10", {
      code: "COUPON_EXPIRED",
      retryable: false,
    });
    expect(outcome.action).toBe("remove");
  });
});

describe("PromoInput rehydrated revalidation with coupon-authority outages", () => {
  it("COUPON_USAGE_UNAVAILABLE keeps the promo and never calls removePromo", async () => {
    mocks.applyPromo.mockResolvedValue({
      success: false,
      error: {
        code: "COUPON_USAGE_UNAVAILABLE",
        message: "Coupon usage tracking is temporarily unavailable.",
        retryable: true,
      },
    });
    const onChanged = vi.fn();

    await mount(onChanged);

    expect(mocks.removePromo).not.toHaveBeenCalled();
    expect(onChanged).not.toHaveBeenCalled();
    expect(host!.textContent).toContain("SAVE10");
    expect(host!.textContent).not.toContain("no longer valid");
  });
});
