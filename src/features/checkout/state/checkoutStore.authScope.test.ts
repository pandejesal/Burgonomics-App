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
      orderNotes: "",
      notesScope: { uid: null, storeId: "demo" },
      notesRevision: 7,
    });
    // Author the draft in THIS runtime (the field setter, not a rehydrated row).
    expect(useCheckoutStore.getState().setOrderNotes("Extra spicy, no onions")).toBe(true);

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

    // The root's post-bootstrap guest rehydrate put the legacy row in memory
    // (the exactly cold-start step that used to poison sign-in), but this
    // runtime did not AUTHOR it (`notesScope` is null).
    useCheckoutStore.setState({
      orderNotes: "guest stale notes",
      legacyOrderNotes: "",
      notesScope: null,
      notesRevision: 3,
    });

    signInAs("uid_qa");

    expect(useCheckoutStore.getState().orderNotes).toBe("account saved draft");
    expect(window.localStorage.getItem("burg.checkout::uid_qa")).not.toContain("guest stale notes");
  });

  it("signed-in cold start with no account row does not hydrate the guest legacy draft into the account", () => {
    window.localStorage.setItem(
      "burg.checkout",
      JSON.stringify({ state: { orderNotes: "someone else's guest note" }, version: 4 }),
    );

    // Root's guest rehydrate, but not authored by this runtime.
    useCheckoutStore.setState({
      orderNotes: "someone else's guest note",
      legacyOrderNotes: "",
      notesScope: null,
      notesRevision: 4,
    });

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

  it("never carries a cold-start rehydrated guest row into a signing-in account", () => {
    window.localStorage.setItem(
      "burg.checkout::uid_cold",
      JSON.stringify({ state: { orderNotes: "account saved note" }, version: 4 }),
    );
    useCheckoutStore.setState({
      orderNotes: "guest row from storage",
      legacyOrderNotes: "",
      notesScope: { uid: null, storeId: "hl-road" },
      notesRevision: 2,
    });

    signInAs("uid_cold");

    expect(useCheckoutStore.getState().orderNotes).toBe("account saved note");
  });

  it("clears outlet-bound table and instructions when the outlet changes", () => {
    useCheckoutStore.setState({
      notesScope: { uid: null, storeId: "outlet-a" },
      notesRevision: 2,
      tableNumber: "12",
      deliveryInstructions: "Call on arrival",
      pickupInstructions: "Ring bell",
      diningNotes: "Window seat",
      orderNotes: "no onions",
    });

    useCheckoutStore.getState().bindNotesScope(null, "outlet-b");

    const state = useCheckoutStore.getState();
    expect(state.orderNotes).toBe("");
    expect(state.tableNumber).toBe("");
    expect(state.deliveryInstructions).toBe("");
    expect(state.pickupInstructions).toBe("");
    expect(state.diningNotes).toBe("");
    expect(state.notesScope).toEqual({ uid: null, storeId: "outlet-b" });
  });

  it("clears outlet-bound data on sign-in when the guest drafted at another outlet", () => {
    signInAs(null);
    useCheckoutStore.setState({
      notesScope: { uid: null, storeId: "outlet-a" },
      notesRevision: 5,
      orderNotes: "",
      legacyOrderNotes: "",
      tableNumber: "",
      deliveryInstructions: "",
    });
    useCheckoutStore.getState().setTableNumber("12");
    useCheckoutStore.getState().setDeliveryInstructions("Call on arrival");
    expect(useCheckoutStore.getState().setOrderNotes("no onions")).toBe(true);

    signInAs("uid_outlet_switch");
    // The route binds the account to the outlet it is actually checking out at.
    useCheckoutStore.getState().bindNotesScope("uid_outlet_switch", "outlet-b");

    const state = useCheckoutStore.getState();
    expect(state.orderNotes).toBe("");
    expect(state.tableNumber).toBe("");
    expect(state.deliveryInstructions).toBe("");
    expect(state.notesScope).toEqual({
      uid: "uid_outlet_switch",
      storeId: "outlet-b",
    });
  });

  it("does not merge an account's saved table from a different outlet on guest sign-in", () => {
    signInAs(null);
    window.localStorage.setItem(
      "burg.checkout::uid_cross_outlet",
      JSON.stringify({
        state: {
          orderNotes: "account note",
          deliveryInstructions: "Account instructions",
          tableNumber: "5",
          notesScope: { uid: "uid_cross_outlet", storeId: "outlet-b" },
        },
        version: 4,
      }),
    );
    useCheckoutStore.setState({
      notesScope: { uid: null, storeId: "outlet-a" },
      notesRevision: 4,
      orderNotes: "",
      legacyOrderNotes: "",
      tableNumber: "",
      deliveryInstructions: "",
    });
    expect(useCheckoutStore.getState().setOrderNotes("guest note")).toBe(true);

    signInAs("uid_cross_outlet");
    useCheckoutStore.getState().bindNotesScope("uid_cross_outlet", "outlet-a");

    const state = useCheckoutStore.getState();
    expect(state.orderNotes).toBe("guest note");
    expect(state.tableNumber).toBe("");
    expect(state.deliveryInstructions).toBe("");
  });

  it("merges the guest handoff without erasing the account's saved fields", () => {
    signInAs(null);
    window.localStorage.setItem(
      "burg.checkout::uid_merge",
      JSON.stringify({
        state: {
          orderNotes: "account draft",
          deliveryInstructions: "Leave at door",
          tableNumber: "5",
        },
        version: 4,
      }),
    );
    useCheckoutStore.setState({
      notesScope: null,
      notesRevision: 1,
      orderNotes: "",
      legacyOrderNotes: "",
      deliveryInstructions: "",
      pickupInstructions: "",
      diningNotes: "",
      tableNumber: "",
    });
    expect(useCheckoutStore.getState().setOrderNotes("no onions")).toBe(true);

    signInAs("uid_merge");

    const state = useCheckoutStore.getState();
    expect(state.orderNotes).toBe("no onions");
    expect(state.deliveryInstructions).toBe("Leave at door");
    expect(state.tableNumber).toBe("5");
  });
});
