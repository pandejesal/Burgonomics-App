/**
 * Cold-start persistence regression: importing the checkout store (or the
 * auth source configuring it) must never write CHECKOUT_EMPTY over the guest
 * row before the root rehydrates after bootstrap.
 *
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const GUEST_ROW = JSON.stringify({
  state: {
    orderNotes: "Extra spicy, no onions",
    deliveryInstructions: "Call on arrival",
    tableNumber: "12",
    notesScope: { uid: null, storeId: "hl-road" },
  },
  version: 4,
});

describe("checkout cold start does not rewrite the guest draft", () => {
  beforeEach(() => {
    vi.resetModules();
    window.localStorage.clear();
  });

  it("leaves the guest row byte-identical while auth bootstraps as guest", async () => {
    window.localStorage.setItem("burg.checkout", GUEST_ROW);
    const scoped = await import("@/features/auth/utils/scopedPersistence");
    const listeners: Array<(state: { user: { id?: string } | null }) => void> = [];
    scoped.configureAuthUidSource({
      getUid: () => null,
      subscribe: (listener) => {
        listeners.push(listener);
        return () => {};
      },
    });
    const { useCheckoutStore } = await import("./checkoutStore");

    expect(listeners.length).toBeGreaterThan(0);
    expect(useCheckoutStore.getState().orderNotes).toBe("");
    expect(window.localStorage.getItem("burg.checkout")).toBe(GUEST_ROW);
  });

  it("does not copy the guest row into a signed-in scope on the initial emit", async () => {
    window.localStorage.setItem("burg.checkout", GUEST_ROW);
    window.localStorage.setItem(
      "burg.checkout::uid_qa",
      JSON.stringify({ state: { orderNotes: "account draft" }, version: 4 }),
    );
    const scoped = await import("@/features/auth/utils/scopedPersistence");
    scoped.configureAuthUidSource({
      getUid: () => "uid_qa",
      subscribe: () => () => {},
    });
    const { useCheckoutStore } = await import("./checkoutStore");

    expect(useCheckoutStore.getState().orderNotes).toBe("account draft");
    expect(window.localStorage.getItem("burg.checkout")).toBe(GUEST_ROW);
  });
});
