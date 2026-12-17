/** @vitest-environment jsdom */
/**
 * W6-R1-F1 — revalidating a rehydrated promo must not delete a still-valid
 * coupon because the CHECK failed.
 *
 * The old rule was inverted: every non-retryable failure (AUTH_REQUIRED,
 * `*_NOT_CONFIGURED`, a stale/5xx `PRICING_CALCULATION_ERROR`) cleared the
 * promo and told the customer the coupon was dead. Only a definitive
 * coupon-death code may remove it; an auth refusal keeps the promo and asks the
 * customer to sign in again.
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

import { PromoInput } from "./PromoInput";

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
  // Flush the mount-time revalidation promise.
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

describe("PromoInput revalidation keeps a valid coupon when the check fails", () => {
  it("AUTH_REQUIRED keeps the promo, does not remove it, and asks the customer to sign in", async () => {
    mocks.applyPromo.mockResolvedValue({
      success: false,
      error: {
        code: "AUTH_REQUIRED",
        message: "Your session expired. Please sign in again to use offers.",
        retryable: false,
      },
    });
    const onChanged = vi.fn();

    await mount(onChanged);

    expect(mocks.applyPromo).toHaveBeenCalledWith({ code: "SAVE10", offerId: "SAVE10" });
    expect(mocks.removePromo).not.toHaveBeenCalled();
    // The applied coupon is still rendered.
    expect(host!.textContent).toContain("SAVE10");
    expect(host!.textContent).toContain("Sign in again to re-check coupon SAVE10");
    expect(host!.textContent).not.toContain("no longer valid");
    expect(onChanged).not.toHaveBeenCalled();
  });

  it("COUPON_EXPIRED is a definitive death: the promo is removed with an explicit message", async () => {
    mocks.applyPromo.mockResolvedValue({
      success: false,
      error: {
        code: "COUPON_EXPIRED",
        message: "This coupon has expired.",
        retryable: false,
      },
    });
    const onChanged = vi.fn();

    await mount(onChanged);

    expect(mocks.removePromo).toHaveBeenCalledTimes(1);
    expect(host!.textContent).toContain("Coupon SAVE10 is no longer valid and was removed.");
    expect(onChanged).toHaveBeenCalledTimes(1);
  });
});
