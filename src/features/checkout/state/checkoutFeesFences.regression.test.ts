/**
 * Regression: checkout-fee fences (seq/key) and quote parsing.
 *
 * 1. `reset()` rewound `feesRequestSeq` to 0, so a pre-reset in-flight token
 *    was re-issued by the next request and a stale answer could pass BOTH
 *    fences (same seq, same key) over the fresh quote.
 * 2. An identity switch left the previous account's ready quote (and its
 *    uid-bound deliveryQuoteId) live for the new account.
 * 3. COD caps / expiries sent as numeric strings were rejected (cap → deny
 *    -all 0, expiry → whole quote invalid), and "" parsed as a ₹0 fee.
 *
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it } from "vitest";
import { configureAuthUidSource } from "@/features/auth/utils/scopedPersistence";
import {
  parseCashOnDelivery,
  parseCheckoutFees,
  parseExpiresAt,
} from "@/features/checkout/services/deliveryQuoteService";
import type { CheckoutFeesReady } from "./checkoutFeesTypes";
import { useCheckoutStore } from "./checkoutStore";

let emitAuth: (state: { user: { id?: string } | null }) => void = () => {};
let currentUid: string | null = null;
let listeners: Array<(state: { user: { id?: string } | null }) => void> = [];

configureAuthUidSource({
  getUid: () => currentUid,
  subscribe: (listener) => {
    listeners.push(listener);
    emitAuth = (state) => {
      for (const registered of listeners) registered(state);
    };
    return () => {
      listeners = listeners.filter((registered) => registered !== listener);
    };
  },
});

function signInAs(uid: string | null) {
  currentUid = uid;
  emitAuth({ user: uid ? { id: uid } : null });
}

const readyTakeaway: CheckoutFeesReady = {
  status: "ready",
  orderType: "takeaway",
  packagingFee: 15,
  deliveryFee: 0,
  deliveryQuoteId: null,
  provider: null,
  expiresAt: null,
  cashOnDelivery: { enabled: true, maxOrderValuePaise: null },
};

const KEY = "store_a||takeaway|||";

beforeEach(() => {
  window.localStorage.clear();
});

describe("fees seq/key fences", () => {
  it("never rewinds the sequence across reset(), so a pre-reset answer stays fenced", () => {
    const staleSeq = useCheckoutStore.getState().beginFeesRequest(KEY);
    useCheckoutStore.getState().reset();

    const freshSeq = useCheckoutStore.getState().beginFeesRequest(KEY);
    expect(freshSeq).not.toBe(staleSeq);
    expect(freshSeq).toBeGreaterThan(staleSeq);

    // The pre-reset response lands after the fresh request began: rejected.
    expect(useCheckoutStore.getState().applyCheckoutFees(staleSeq, KEY, readyTakeaway)).toBe(false);
    expect(useCheckoutStore.getState().checkoutFees.status).toBe("loading");

    // And it cannot overwrite the fresh quote once that has applied.
    expect(useCheckoutStore.getState().applyCheckoutFees(freshSeq, KEY, readyTakeaway)).toBe(true);
    const newer: CheckoutFeesReady = { ...readyTakeaway, packagingFee: 20 };
    expect(useCheckoutStore.getState().applyCheckoutFees(freshSeq, KEY, newer)).toBe(true);
    expect(useCheckoutStore.getState().applyCheckoutFees(staleSeq, KEY, readyTakeaway)).toBe(false);
    expect(useCheckoutStore.getState().checkoutFees).toMatchObject({ packagingFee: 20 });
  });

  it("bumps the sequence on resetCheckoutFees()", () => {
    const seq = useCheckoutStore.getState().beginFeesRequest(KEY);
    useCheckoutStore.getState().resetCheckoutFees();
    const state = useCheckoutStore.getState();
    expect(state.feesRequestSeq).toBe(seq + 1);
    expect(state.feesKey).toBeNull();
    expect(state.checkoutFees.status).toBe("idle");
    expect(state.applyCheckoutFees(seq, KEY, readyTakeaway)).toBe(false);
  });

  it("clears the ready quote and fences in-flight answers on identity switch", () => {
    signInAs("uid_a");
    const seqA = useCheckoutStore.getState().beginFeesRequest(KEY);
    expect(useCheckoutStore.getState().applyCheckoutFees(seqA, KEY, readyTakeaway)).toBe(true);
    expect(useCheckoutStore.getState().checkoutFees.status).toBe("ready");

    signInAs("uid_b");
    const state = useCheckoutStore.getState();
    expect(state.checkoutFees.status).toBe("idle");
    expect(state.feesKey).toBeNull();
    expect(state.feesRequestSeq).toBeGreaterThan(seqA);
    // uid_a's late answer must not land under uid_b.
    expect(state.applyCheckoutFees(seqA, KEY, readyTakeaway)).toBe(false);
  });
});

describe("COD cap parsing", () => {
  it("accepts a numeric-string cap, like the money-field parser", () => {
    expect(parseCashOnDelivery({ enabled: true, maxOrderValuePaise: "25000" })).toEqual({
      enabled: true,
      maxOrderValuePaise: 25000,
    });
  });

  it("still fails closed on malformed caps", () => {
    for (const bad of ["", "lots", "250.5", 0, -5, 100.5, undefined]) {
      expect(
        parseCashOnDelivery({ enabled: true, maxOrderValuePaise: bad }).maxOrderValuePaise,
        `cap ${String(bad)}`,
      ).toBe(0);
    }
    expect(parseCashOnDelivery({ enabled: true, maxOrderValuePaise: null })).toEqual({
      enabled: true,
      maxOrderValuePaise: null,
    });
  });
});

describe("expiry parsing", () => {
  it("accepts numeric-string epochs in ms and seconds", () => {
    expect(parseExpiresAt("1893456000000")).toBe(1893456000000);
    expect(parseExpiresAt("1893456000")).toBe(1893456000000);
    expect(parseExpiresAt(1893456000)).toBe(1893456000000);
  });

  it("rejects dead epochs instead of minting an expired ready quote", () => {
    for (const dead of [0, -5, "0", "", "  ", null, undefined]) {
      expect(parseExpiresAt(dead), `expiry ${String(dead)}`).toBeNull();
    }
    expect(parseExpiresAt({ _seconds: 1893456000 })).toBe(1893456000000);
    expect(parseExpiresAt({ _seconds: 0 })).toBeNull();
  });

  it("keeps ISO strings working", () => {
    expect(parseExpiresAt("2030-01-01T00:00:00.000Z")).toBe(Date.parse("2030-01-01T00:00:00.000Z"));
  });
});

describe("fee parsing", () => {
  it("does not read an empty string as a ₹0 fee", () => {
    expect(parseCheckoutFees({ packagingFee: "" }, "takeaway")).toBeNull();
    expect(parseCheckoutFees({ packagingFee: "  " }, "takeaway")).toBeNull();
    expect(
      parseCheckoutFees(
        {
          serviceable: true,
          packagingFee: 15,
          deliveryFee: "",
          deliveryQuoteId: "dfq_1",
          expiresAt: Date.now() + 60_000,
        },
        "delivery",
      ),
    ).toBeNull();
  });

  it("accepts a delivery quote whose expiry arrives as a numeric string", () => {
    const parsed = parseCheckoutFees(
      {
        serviceable: true,
        packagingFee: 15,
        deliveryFee: 40,
        deliveryQuoteId: "dfq_1",
        provider: "borzo",
        expiresAt: String(Date.now() + 60_000),
      },
      "delivery",
    );
    expect(parsed).toMatchObject({ serviceable: true, deliveryFee: 40 });
  });
});
