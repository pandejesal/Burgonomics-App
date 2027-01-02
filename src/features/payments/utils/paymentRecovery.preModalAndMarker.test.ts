/** @vitest-environment jsdom */
import { afterEach, describe, expect, it } from "vitest";
import {
  clearOpenModalMarker,
  consumeRazorpayRedirectParams,
  consumeStaleOpenModalMarker,
  isPreModalCheckoutError,
  isProvenGatewayDecline,
  isServerOrderProvenUncaptured,
} from "./paymentRecovery";

const MARKER_KEY = "burg.rzp.openModal";

describe("isPreModalCheckoutError — strictly pre-modal codes only", () => {
  it("matches ONLY SDK_LOAD_FAILED (Razorpay modal never opened)", () => {
    expect(isPreModalCheckoutError("SDK_LOAD_FAILED")).toBe(true);
  });

  it("does NOT classify gateway declines, network errors or post-gateway codes as pre-modal", () => {
    for (const code of [
      "PAYMENT_FAILED",
      "PAYMENT_DECLINED",
      "BAD_REQUEST_ERROR",
      "NETWORK_ERROR",
      "TIMEOUT",
      "SIGNATURE_MISSING",
      "VERIFICATION_FAILED",
      "PAYMENT_SYNC_PENDING",
      "sdk_load_failed", // exact code, never fuzzy case-insensitive matching
      "",
      "",
    ]) {
      expect(isPreModalCheckoutError(code)).toBe(false);
    }
    expect(isPreModalCheckoutError(null)).toBe(false);
    expect(isPreModalCheckoutError(undefined)).toBe(false);
    expect(isPreModalCheckoutError(503)).toBe(false);
  });

  it("does not loosen PROVEN_GATEWAY_DECLINE or isServerOrderProvenUncaptured", () => {
    expect(isProvenGatewayDecline("PAYMENT_DECLINED")).toBe(true);
    expect(isProvenGatewayDecline("PAYMENT_FAILED")).toBe(false);
    expect(isServerOrderProvenUncaptured({ payment: { status: "pending" } })).toBe(false);
    expect(
      isServerOrderProvenUncaptured({
        payment: { status: "failed" },
        reconciliation: null,
      }),
    ).toBe(true);
  });
});

describe("consumeStaleOpenModalMarker — WebView OS-kill breadcrumb reader", () => {
  afterEach(() => {
    sessionStorage.clear();
  });

  it("returns a fresh marker info without deleting it", () => {
    const at = Date.now() - 5_000;
    sessionStorage.setItem(
      MARKER_KEY,
      JSON.stringify({ gatewayOrderId: "order_ABCDEFGHIJKLMN", at }),
    );

    expect(consumeStaleOpenModalMarker()).toEqual({ gatewayOrderId: "order_ABCDEFGHIJKLMN", at });
    expect(sessionStorage.getItem(MARKER_KEY)).not.toBeNull();
  });

  it("removes and ignores a stale marker older than maxAgeMs", () => {
    sessionStorage.setItem(
      MARKER_KEY,
      JSON.stringify({ gatewayOrderId: "order_ABCDEFGHIJKLMN", at: Date.now() - 31 * 60 * 1000 }),
    );

    expect(consumeStaleOpenModalMarker()).toBeNull();
    expect(sessionStorage.getItem(MARKER_KEY)).toBeNull();
  });

  it("honours a custom maxAgeMs", () => {
    sessionStorage.setItem(
      MARKER_KEY,
      JSON.stringify({ gatewayOrderId: "order_ABCDEFGHIJKLMN", at: Date.now() - 20_000 }),
    );
    expect(consumeStaleOpenModalMarker(60_000)).not.toBeNull();
    expect(consumeStaleOpenModalMarker(5_000)).toBeNull();
  });

  it("cleans corrupt or malformed records and returns null", () => {
    sessionStorage.setItem(MARKER_KEY, "{not json");
    expect(consumeStaleOpenModalMarker()).toBeNull();
    expect(sessionStorage.getItem(MARKER_KEY)).toBeNull();

    sessionStorage.setItem(MARKER_KEY, JSON.stringify({ at: Date.now() }));
    expect(consumeStaleOpenModalMarker()).toBeNull();
    expect(sessionStorage.getItem(MARKER_KEY)).toBeNull();
  });

  it("returns null when no marker exists", () => {
    expect(consumeStaleOpenModalMarker()).toBeNull();
  });

  it("preserves optional internalOrderId and uid and removes breadcrumb via clearOpenModalMarker", () => {
    const at = Date.now() - 1_000;
    sessionStorage.setItem(
      MARKER_KEY,
      JSON.stringify({
        gatewayOrderId: "order_ABCDEFGHIJKLMN",
        at,
        internalOrderId: "ord_internal_99",
        uid: "cust_abc",
      }),
    );

    expect(consumeStaleOpenModalMarker()).toEqual({
      gatewayOrderId: "order_ABCDEFGHIJKLMN",
      at,
      internalOrderId: "ord_internal_99",
      uid: "cust_abc",
    });
    clearOpenModalMarker();
    expect(sessionStorage.getItem(MARKER_KEY)).toBeNull();
  });
});

describe("consumeRazorpayRedirectParams — UPI / mobile redirect return parser", () => {
  afterEach(() => {
    window.history.replaceState(null, "", "/");
  });

  it("extracts signed Razorpay params and scrubs only those three params from URL", () => {
    window.history.replaceState(
      null,
      "",
      "/payment?orderId=ord_resume_1&razorpay_payment_id=pay_upi_1&razorpay_order_id=order_rzp_1&razorpay_signature=sig_upi_1",
    );
    expect(consumeRazorpayRedirectParams()).toEqual({
      paymentId: "pay_upi_1",
      orderId: "order_rzp_1",
      signature: "sig_upi_1",
    });
    expect(window.location.search).toBe("?orderId=ord_resume_1");
    expect(consumeRazorpayRedirectParams()).toBeNull();
  });

  it("returns null without modifying URL when signature is missing", () => {
    window.history.replaceState(
      null,
      "",
      "/checkout?razorpay_payment_id=pay_partial&razorpay_order_id=order_partial",
    );
    expect(consumeRazorpayRedirectParams()).toBeNull();
    expect(window.location.search).toBe(
      "?razorpay_payment_id=pay_partial&razorpay_order_id=order_partial",
    );
  });
});
