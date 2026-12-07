/** @vitest-environment jsdom */
import { afterEach, describe, expect, it } from "vitest";

/**
 * CASH-FLOWS / Android netbanking.
 *
 * OWNER-REPORT 2026-11-20 asks to "hide Android netbanking". The reason is in
 * `payments.md` Defect 4 and `10-integrations/razorpay.md:90-97`: on Android the
 * Razorpay web checkout opens netbanking in a popup / bank-intent redirect that
 * the Capacitor WebView blocks, because this shell has no Browser bridge — the
 * sheet hangs or closes before the bank page. Cards, UPI and wallets work.
 *
 * The bounded fix is to hide ONLY netbanking on Android native (Razorpay's
 * documented `config.display.hide`), leaving web and iOS untouched, until the
 * bridge exists and has been verified on a device.
 *
 * These tests drive the pure `buildCheckoutOptions` builder directly: since
 * review lane 5 finding 5, `openCheckout` simulates the success callback in
 * every DEV bundle (Vite drops the branch from release builds), so no modal —
 * real or simulated — is involved here.
 */
import { buildCheckoutOptions } from "./razorpayAdapter";

function setPlatform(platform: "android" | "ios" | "web") {
  if (platform === "web") {
    delete (window as unknown as { Capacitor?: unknown }).Capacitor;
    return;
  }
  (window as unknown as { Capacitor?: unknown }).Capacitor = {
    getPlatform: () => platform,
    isNativePlatform: () => true,
  };
}

const testOrder = {
  orderId: "order_ABCDEFGHIJKLMN",
  razorpayOrderId: "order_ABCDEFGHIJKLMN",
  keyId: "rzp_test_unit",
  amount: 115,
  amountPaise: 11500,
  currency: "INR",
  receipt: "rcpt_1",
} as never;

describe("Android netbanking is hidden at the gateway", () => {
  afterEach(() => {
    setPlatform("web");
  });

  it("hides netbanking on Android native only", () => {
    setPlatform("android");

    const options = buildCheckoutOptions({ order: testOrder });

    expect(options).toMatchObject({
      config: { display: { hide: [{ method: "netbanking" }] } },
    });
    // The rest of the gateway contract is untouched.
    expect(options).toMatchObject({ amount: 11500, currency: "INR", key: "rzp_test_unit" });
  });

  it("leaves web checkout's payment methods alone", () => {
    setPlatform("web");

    const options = buildCheckoutOptions({ order: testOrder });

    expect(options).not.toHaveProperty("config");
  });

  it("leaves iOS checkout's payment methods alone", () => {
    setPlatform("ios");

    const options = buildCheckoutOptions({ order: testOrder });

    expect(options).not.toHaveProperty("config");
  });
});
