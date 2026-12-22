/**
 * Regression: a guest who types a cooking note on the cart, then signs in at
 * checkout (the in-place QuickAuthSheet), lost the note before paying. The
 * auth-scope switch replaced the live draft with the signed-in account's
 * persisted checkout row — which is empty for a fresh account, and an older
 * empty scoped row even defeats the legacy guest fallback. The order then
 * saved `notes: ""` (live: cash order ord_1793524268034_aBOHc5).
 *
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it } from "vitest";
import { configureAuthUidSource } from "@/features/auth/utils/scopedPersistence";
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

describe("checkout hydration is deferred to auth bootstrap", () => {
  it("pins the real persist option and loads only the account scope after bootstrap", async () => {
    // No auto-hydration at module load: before bootstrap the scope resolves to
    // the GUEST key, which may hold another device user's draft.
    expect(useCheckoutStore.persist.getOptions().skipHydration).toBe(true);

    currentUid = null;
    useCheckoutStore.setState({ orderNotes: "" });
    window.localStorage.clear();
    const guestRow = JSON.stringify({ state: { orderNotes: "guest draft" }, version: 4 });
    window.localStorage.setItem("burg.checkout", guestRow);

    // Bootstrap pending: nothing rehydrates, so the guest row is neither read
    // into memory nor consumed/rewritten.
    expect(useCheckoutStore.getState().orderNotes).toBe("");
    expect(window.localStorage.getItem("burg.checkout")).toBe(guestRow);

    // Bootstrap settles as uid_qa and the root rehydrates: only the account's
    // own scope lands; the guest row is left untouched.
    currentUid = "uid_qa";
    const accountRow = JSON.stringify({ state: { orderNotes: "account draft" }, version: 4 });
    window.localStorage.setItem("burg.checkout::uid_qa", accountRow);
    await useCheckoutStore.persist.rehydrate();
    expect(useCheckoutStore.getState().orderNotes).toBe("account draft");
    expect(window.localStorage.getItem("burg.checkout")).toBe(guestRow);
    currentUid = null;
  });
});

describe("checkout notes survive a mid-checkout sign-in", () => {
  beforeEach(() => {
    window.localStorage.clear();
    useCheckoutStore.setState({
      orderNotes: "",
      legacyOrderNotes: "",
      deliveryInstructions: "",
      pickupInstructions: "",
      diningNotes: "",
      tableNumber: "",
      tipAmount: 0,
      notesScope: { uid: null, storeId: "demo" },
      notesRevision: 7,
    });
  });

  it("keeps the guest draft even when the account already has an empty scoped row", () => {
    signInAs(null);
    // An older checkout row for this account exists and carries no notes; the
    // guest draft lives under the legacy key.
    window.localStorage.setItem(
      "burg.checkout::uid_qa",
      JSON.stringify({ state: { orderNotes: "", notesScope: null }, version: 4 }),
    );
    window.localStorage.setItem(
      "burg.checkout",
      JSON.stringify({ state: { orderNotes: "Extra spicy, no onions" }, version: 4 }),
    );
    useCheckoutStore.setState({
      orderNotes: "Extra spicy, no onions",
      notesScope: { uid: null, storeId: "demo" },
      notesRevision: 7,
    });

    signInAs("uid_qa");

    const state = useCheckoutStore.getState();
    expect(state.orderNotes).toBe("Extra spicy, no onions");
    expect(state.notesRevision).toBeGreaterThan(7);
  });

  it("does not carry one signed-in account's draft into another account", () => {
    signInAs(null);
    signInAs("uid_a");
    useCheckoutStore.setState({
      orderNotes: "Account A note",
      notesScope: { uid: "uid_a", storeId: "demo" },
    });

    signInAs("uid_b");

    expect(useCheckoutStore.getState().orderNotes).not.toBe("Account A note");
  });
});

describe("checkout cold-start and live guest draft handoff regressions", () => {
  beforeEach(() => {
    window.localStorage.clear();
    useCheckoutStore.setState({
      orderNotes: "",
      legacyOrderNotes: "",
      deliveryInstructions: "",
      pickupInstructions: "",
      diningNotes: "",
      tableNumber: "",
      tipAmount: 0,
      notesScope: null,
      notesRevision: 0,
    });
  });

  it("signed-in cold start keeps the account's saved draft and never adopts the guest legacy row", () => {
    window.localStorage.setItem(
      "burg.checkout",
      JSON.stringify({ state: { orderNotes: "guest stale notes" }, version: 4 }),
    );
    window.localStorage.setItem(
      "burg.checkout::uid_qa",
      JSON.stringify({ state: { orderNotes: "account saved draft" }, version: 4 }),
    );

    // Bootstrap resolves the uid as guest first and hydrates the guest legacy
    // row into memory (the exact cold-start step that used to poison sign-in).
    signInAs(null);
    expect(useCheckoutStore.getState().orderNotes).toBe("guest stale notes");

    signInAs("uid_qa");

    expect(useCheckoutStore.getState().orderNotes).toBe("account saved draft");
    expect(window.localStorage.getItem("burg.checkout::uid_qa")).not.toContain("guest stale notes");
  });

  it("signed-in cold start with no account row does not hydrate the guest legacy draft into the account", () => {
    window.localStorage.setItem(
      "burg.checkout",
      JSON.stringify({ state: { orderNotes: "someone else's guest note" }, version: 4 }),
    );

    signInAs(null);
    signInAs("uid_new");

    expect(useCheckoutStore.getState().orderNotes).toBe("");
    expect(window.localStorage.getItem("burg.checkout::uid_new") ?? "").not.toContain(
      "someone else's guest note",
    );
  });

  it("carries a guest draft authored in this runtime across a mid-flow sign-in", () => {
    signInAs(null);
    useCheckoutStore.setState({ notesScope: null, notesRevision: 0 });
    expect(useCheckoutStore.getState().setOrderNotes("Extra spicy, no onions")).toBe(true);
    window.localStorage.setItem(
      "burg.checkout::uid_qa",
      JSON.stringify({ state: { orderNotes: "old account draft" }, version: 4 }),
    );

    signInAs("uid_qa");

    expect(useCheckoutStore.getState().orderNotes).toBe("Extra spicy, no onions");
  });

  it("carries a guest table number / instructions entered without order notes across sign-in", () => {
    signInAs(null);
    useCheckoutStore.setState({
      notesScope: null,
      notesRevision: 0,
      orderNotes: "",
      tableNumber: "",
      deliveryInstructions: "",
    });
    useCheckoutStore.getState().setTableNumber("12");
    useCheckoutStore.getState().setDeliveryInstructions("Call on arrival");

    signInAs("uid_qa");

    const state = useCheckoutStore.getState();
    expect(state.tableNumber).toBe("12");
    expect(state.deliveryInstructions).toBe("Call on arrival");
  });
});
