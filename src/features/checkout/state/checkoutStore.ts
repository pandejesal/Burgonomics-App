/**
 * Checkout UI state. Owns the *form* fields collected on the Checkout
 * screen — order-level notes and fulfillment-specific instructions.
 * All of these are persisted so a mid-flow auth round-trip preserves
 * every keystroke.
 *
 * Cart lines, store, and fulfillment method are NOT owned here — they
 * remain in `useCartStore` and `useStoreSelection` respectively.
 *
 * Loop 36/120 privacy (finding 6): notes/instructions are persisted
 * per signed-in user (guests keep the legacy key). A live guest's keystrokes
 * survive a mid-flow sign-in only when this runtime actually observed a real
 * guest author; a cold-start bootstrap (or a dead session's legacy row) is
 * never adopted into a signed-in account's draft.
 *
 * D31–D33: loyalty redemption is withdrawn from the customer app. The
 * field survives only so legacy persisted state can be read; every write
 * is forced to 0 and the order/payment payloads pin 0 independently.
 */
import { create } from "zustand";
import { persist, createJSONStorage } from "zustand/middleware";
import {
  INITIAL_CHECKOUT_FEES,
  type CheckoutFeesState,
} from "@/features/checkout/state/checkoutFeesTypes";
import {
  scopedNamespacedStorage,
  browserOrMemoryStorage,
  currentScopedUid,
  onAuthUidChange,
  readScopedPersisted,
} from "@/features/auth/utils/scopedPersistence";
import {
  applyOrderNotesEdit,
  sanitizePersistedOrderNotes,
} from "@/features/checkout/utils/orderNotes";

export type CheckoutStatus =
  | "idle"
  | "loading"
  | "guest"
  | "authenticated"
  | "address_required"
  | "invalid"
  | "ready"
  | "error";

interface NotesScope {
  uid: string | null;
  storeId: string | null;
}

/**
 * A captured mark of the draft that existed BEFORE an async order/payment
 * call. Clearing is only allowed while the draft is still exactly this one —
 * a newer draft written under the same account/outlet must survive a slow
 * completion of the previous order.
 */
export interface NotesDraftMark extends NotesScope {
  /** Monotonic draft revision at capture time. */
  revision: number;
}

interface CheckoutState {
  /** Kitchen/order note. At most 240 UTF-16 units; overflow is rejected. */
  orderNotes: string;
  /**
   * Oversized note inherited from an older build (`> 240` units). Held for
   * explicit review, never included in an order, and blocks payment until
   * the customer resolves it.
   */
  legacyOrderNotes: string;
  deliveryInstructions: string;
  pickupInstructions: string;
  diningNotes: string;
  tableNumber: string;
  /**
   * Delivery-partner tip (₹). OWNER DECISION 2026-11-25 #1: the tip is HIDDEN
   * at launch. The field survives only so legacy persisted state can be read;
   * every writer is gone, every payload omits it, and no screen displays or
   * charges it.
   */
  tipAmount: number;
  /**
   * WhatsApp order-update consent (owner decision 2026-11-25 #3). OFF by
   * default: only an explicit tick-box sets it, and the ISO timestamp records
   * when that consent was given.
   */
  whatsappOptIn: boolean;
  whatsappOptInAt: string | null;
  /**
   * Legacy loyalty redemption choice. D31–D33 withdrew redemption from the
   * customer app; the field is kept for storage-shape compatibility and is
   * always 0. Transport layers pin 0 as well, so a stale persisted value can
   * never reach an order or payment payload.
   */
  loyaltyPointsToRedeem: number;
  /**
   * Server-quoted checkout fees for the current order (R8). NOT persisted: a
   * quote is only valid for the basket/address it was taken against, so a
   * stale one restored from localStorage would show a fee the server refuses.
   */
  checkoutFees: CheckoutFeesState;
  /** Monotonic request id: a stale quote response can never overwrite a newer one. */
  feesRequestSeq: number;
  /** Context key the current request/in-flight quote belongs to. */
  feesKey: string | null;

  /** Account/outlet the current draft was written under (lifecycle fence). */
  notesScope: NotesScope | null;
  /**
   * Monotonic draft revision. Incremented on every note write, legacy
   * resolution and scope reset, so an order that finishes late can clear only
   * the exact draft it was placed with — never a newer note typed while the
   * payment was in flight under the same account/outlet.
   */
  notesRevision: number;

  /** Returns false when the change was rejected (over the 240-unit ceiling). */
  setOrderNotes: (v: string) => boolean;
  setDeliveryInstructions: (v: string) => void;
  setPickupInstructions: (v: string) => void;
  setDiningNotes: (v: string) => void;
  setTableNumber: (v: string) => void;
  setTipAmount: (v: number) => void;
  /** Explicit, revocable WhatsApp consent. OFF unless ticked by the customer. */
  setWhatsappOptIn: (optIn: boolean) => void;
  setLoyaltyPointsToRedeem: (v: number) => void;
  /** Starts a quote request, invalidating every in-flight one; returns its token. */
  beginFeesRequest: (key: string) => number;
  /** Applies a response only when it still belongs to the newest request. */
  applyCheckoutFees: (seq: number, key: string, next: CheckoutFeesState) => boolean;
  resetCheckoutFees: () => void;
  /** Explicit legacy-review outcome. `value` is the accepted note. */
  resolveLegacyOrderNotes: (decision: "keep" | "discard", value?: string) => void;
  /** Adopt or clear a draft when the account/outlet scope changes. */
  bindNotesScope: (uid: string | null, storeId: string | null) => void;
  /**
   * Capture the draft identity BEFORE an async place/pay call. `revision` plus
   * the account/outlet pair is what `clearNotesAfterCompletedOrder` compares.
   */
  captureNotesDraft: (uid: string | null, storeId: string | null) => NotesDraftMark;
  /**
   * Clear the draft after a completed order — only while it is still the exact
   * draft (scope + revision) that placed it. A newer draft written under the
   * same account/outlet while the order was in flight is preserved.
   */
  clearNotesAfterCompletedOrder: (mark: NotesDraftMark) => void;
  reset: () => void;
}

/**
 * Uid that authored the live draft (runtime only, never persisted).
 * `undefined` = no live-guest-authored draft in this runtime (cold start /
 * rehydrate); `null` = a guest actually authored keystrokes in this runtime
 * (those must survive a mid-flow sign-in); string = the account that authored
 * the live draft.
 */
let lastNotesAuthorUid: string | null | undefined = undefined;

const initial = {
  orderNotes: "",
  legacyOrderNotes: "",
  deliveryInstructions: "",
  pickupInstructions: "",
  diningNotes: "",
  tableNumber: "",
  tipAmount: 0,
  whatsappOptIn: false,
  whatsappOptInAt: null,
  loyaltyPointsToRedeem: 0,
  checkoutFees: INITIAL_CHECKOUT_FEES,
  feesRequestSeq: 0,
  feesKey: null,
  notesScope: null as NotesScope | null,
  notesRevision: 0,
};

export const useCheckoutStore = create<CheckoutState>()(
  persist(
    (set, get) => ({
      ...initial,
      setOrderNotes: (v) => {
        const current = get();
        const result = applyOrderNotesEdit(current.orderNotes, v);
        if (!result.ok) return false;
        // Remember WHO authored the draft. The screen also binds scope on
        // mount, but a guest→login switch must be able to tell a guest draft
        // from another account's even before that effect runs.
        lastNotesAuthorUid = currentScopedUid();
        set({ orderNotes: result.value, notesRevision: current.notesRevision + 1 });
        return true;
      },
      setDeliveryInstructions: (v) => {
        lastNotesAuthorUid = currentScopedUid();
        set({ deliveryInstructions: v.slice(0, 160) });
      },
      setPickupInstructions: (v) => {
        lastNotesAuthorUid = currentScopedUid();
        set({ pickupInstructions: v.slice(0, 160) });
      },
      setDiningNotes: (v) => {
        lastNotesAuthorUid = currentScopedUid();
        set({ diningNotes: v.slice(0, 160) });
      },
      setTableNumber: (v) => {
        lastNotesAuthorUid = currentScopedUid();
        set({ tableNumber: v.slice(0, 20) });
      },
      setTipAmount: (v) =>
        set({ tipAmount: Number.isFinite(v) ? Math.min(10000, Math.max(0, Math.floor(v))) : 0 }),
      setWhatsappOptIn: (optIn) =>
        set({
          whatsappOptIn: optIn === true,
          // The consent stamp is written when the box is TICKED and cleared when
          // it is unticked: consent without a time is not consent (2026-11-25 #3).
          whatsappOptInAt: optIn === true ? new Date().toISOString() : null,
        }),
      // D31–D33: redemption withdrew from the customer app — always zero.
      setLoyaltyPointsToRedeem: () => set({ loyaltyPointsToRedeem: 0 }),
      // Defensive: a corrupt/negative quote must never price a ₹0 delivery.
      beginFeesRequest: (key) => {
        let seq = 0;
        set((state) => {
          seq = state.feesRequestSeq + 1;
          return { feesRequestSeq: seq, feesKey: key, checkoutFees: { status: "loading" } };
        });
        return seq;
      },
      applyCheckoutFees: (seq, key, next) => {
        const state = get();
        if (seq !== state.feesRequestSeq || key !== state.feesKey) return false;
        set({ checkoutFees: next });
        return true;
      },
      // Bump the sequence too: resetting the key alone leaves the in-flight
      // token one `beginFeesRequest` away from being re-issued verbatim.
      resetCheckoutFees: () =>
        set((s) => ({
          checkoutFees: INITIAL_CHECKOUT_FEES,
          feesKey: null,
          feesRequestSeq: s.feesRequestSeq + 1,
        })),
      resolveLegacyOrderNotes: (decision, value) => {
        if (decision === "discard" || typeof value !== "string") {
          set({ legacyOrderNotes: "", notesRevision: get().notesRevision + 1 });
          return;
        }
        const accepted = applyOrderNotesEdit("", value);
        // Only an in-range note may replace the oversized draft; anything
        // still over the ceiling stays in review instead of being truncated.
        if (!accepted.ok) return;
        lastNotesAuthorUid = currentScopedUid();
        set({
          orderNotes: accepted.value,
          legacyOrderNotes: "",
          notesRevision: get().notesRevision + 1,
        });
      },
      bindNotesScope: (uid, storeId) => {
        const current = get();
        const binding = current.notesScope;
        if (!binding) {
          set({ notesScope: { uid, storeId } });
          return;
        }
        const outletChanged =
          binding.storeId !== null && storeId !== null && binding.storeId !== storeId;
        const accountChanged = binding.uid !== null && uid !== null && binding.uid !== uid;
        if (outletChanged || accountChanged) {
          lastNotesAuthorUid = uid !== null ? uid : undefined;
          set({
            orderNotes: "",
            legacyOrderNotes: "",
            // Outlet/account-bound form data must not follow the customer to
            // another outlet: a table number from outlet A would otherwise
            // reach outlet B's kitchen ticket.
            deliveryInstructions: "",
            pickupInstructions: "",
            diningNotes: "",
            tableNumber: "",
            notesScope: { uid, storeId },
            notesRevision: current.notesRevision + 1,
          });
          return;
        }
        // Adopt a guest draft into the signed-in scope (guest → auth handoff).
        // The keystrokes are preserved, but this is a new draft generation for
        // any order that captured the guest mark.
        if (binding.uid === null && uid !== null) {
          lastNotesAuthorUid = uid;
          set({ notesScope: { uid, storeId }, notesRevision: current.notesRevision + 1 });
        }
      },
      captureNotesDraft: (uid, storeId) => ({
        uid,
        storeId,
        revision: get().notesRevision,
      }),
      clearNotesAfterCompletedOrder: (mark) => {
        const current = get();
        const binding = current.notesScope;
        const sameDraft =
          binding !== null &&
          binding.uid === mark.uid &&
          binding.storeId === mark.storeId &&
          current.notesRevision === mark.revision;
        // uid+outlet alone is not enough: a newer draft may have been typed
        // under the SAME account/outlet while this order was being paid. Only
        // the exact revision captured before the order clears.
        if (!sameDraft) return;
        lastNotesAuthorUid = undefined;
        set({
          orderNotes: "",
          legacyOrderNotes: "",
          notesRevision: current.notesRevision + 1,
          tipAmount: 0,
          // Consent is per order and must never be inherited by the next one:
          // the tick-box starts OFF again (owner decision 2026-11-25 #3).
          whatsappOptIn: false,
          whatsappOptInAt: null,
          loyaltyPointsToRedeem: 0,
          deliveryInstructions: "",
          pickupInstructions: "",
          diningNotes: "",
          tableNumber: "",
        });
      },
      reset: () => {
        lastNotesAuthorUid = undefined;
        set((current) => ({
          ...initial,
          notesRevision: current.notesRevision + 1,
          // Never rewind the quote sequence to `initial`'s 0: a pre-reset
          // in-flight token would be re-issued by the next request and the
          // stale answer could then pass BOTH fences (same seq, same key).
          feesRequestSeq: current.feesRequestSeq + 1,
          feesKey: null,
        }));
      },
    }),
    {
      name: "burg.checkout",
      version: 4,
      // The persistence scope resolves the uid at call time: auto-hydrating at
      // module load would read the GUEST key before auth bootstrap settles and
      // adopt another device user's draft. The root finally rehydrates after
      // bootstrap and onAuthUidChange re-scopes (same discipline as cart/orders).
      skipHydration: true,
      // Persistence is strictly uid-scoped: the legacy guest row is never
      // adopted by a signed-in rehydrate (a live guest draft is handed off by
      // the auth listener below, based on runtime authorship).
      storage: createJSONStorage(() => scopedNamespacedStorage(browserOrMemoryStorage())),
      partialize: (s) => ({
        orderNotes: s.orderNotes,
        legacyOrderNotes: s.legacyOrderNotes,
        deliveryInstructions: s.deliveryInstructions,
        pickupInstructions: s.pickupInstructions,
        diningNotes: s.diningNotes,
        tableNumber: s.tableNumber,
        loyaltyPointsToRedeem: s.loyaltyPointsToRedeem,
        notesScope: s.notesScope,
      }),
      merge: (persisted, current) => {
        const p = (persisted ?? {}) as Record<string, unknown>;
        const sanitized = sanitizePersistedOrderNotes(p.orderNotes, p.legacyOrderNotes);
        return {
          ...current,
          ...(persisted as Partial<CheckoutState>),
          orderNotes: sanitized.orderNotes,
          legacyOrderNotes: sanitized.legacyOrderNotes,
          // A persisted redemption choice from the withdrawn wallet feature
          // must never be revived by a reload or a deep link.
          loyaltyPointsToRedeem: 0,
          // The tip is not persisted at all (owner decision 2026-11-25 #1): a
          // legacy stored amount must never resurface in a bill.
          tipAmount: 0,
          // WhatsApp consent is deliberately NOT persisted: a reload, a new tab
          // or a later visit starts unticked, so consent is only ever sent for a
          // box the customer ticked in THIS checkout (2026-11-25 #3).
          whatsappOptIn: false,
          whatsappOptInAt: null,
          // The revision is runtime-only: it exists to fence an in-flight
          // order, and a reload starts a fresh draft timeline. Bump it so an
          // order captured before the reload cannot clear the restored draft.
          notesRevision: (current.notesRevision ?? 0) + 1,
          notesScope:
            p.notesScope && typeof p.notesScope === "object" ? (p.notesScope as NotesScope) : null,
        };
      },
      // v3 → v4 only added the legacy-review field; the sanitizer in `merge`
      // decides what survives, so an upgrade keeps the customer's draft.
      migrate: (persisted) => persisted as CheckoutState,
    },
  ),
);

// Loop 36/120 (finding 6): re-scope on identity change — never carry user
// A's notes into user B's session. Incoming scope read first (poisoning-
// safe); the legacy fallback preserves the guest→login handoff above.
interface ScopedCheckout {
  orderNotes: string;
  legacyOrderNotes: string;
  deliveryInstructions: string;
  pickupInstructions: string;
  diningNotes: string;
  tableNumber: string;
  tipAmount: number;
  loyaltyPointsToRedeem: number;
  notesScope: NotesScope | null;
}

const CHECKOUT_EMPTY: ScopedCheckout = {
  orderNotes: "",
  legacyOrderNotes: "",
  deliveryInstructions: "",
  pickupInstructions: "",
  diningNotes: "",
  tableNumber: "",
  tipAmount: 0,
  loyaltyPointsToRedeem: 0,
  notesScope: null,
};

const str = (v: unknown, max: number): string => (typeof v === "string" ? v.slice(0, max) : "");

function readCheckoutScope(uid: string | null): ScopedCheckout {
  return readScopedPersisted<ScopedCheckout>(
    "burg.checkout",
    uid,
    (state) => {
      const sanitized = sanitizePersistedOrderNotes(state.orderNotes, state.legacyOrderNotes);
      return {
        orderNotes: sanitized.orderNotes,
        legacyOrderNotes: sanitized.legacyOrderNotes,
        deliveryInstructions: str(state.deliveryInstructions, 160),
        pickupInstructions: str(state.pickupInstructions, 160),
        diningNotes: str(state.diningNotes, 160),
        tableNumber: str(state.tableNumber, 20),
        // A legacy tip is never restored (owner decision 2026-11-25 #1).
        tipAmount: 0,
        loyaltyPointsToRedeem: 0,
        notesScope:
          state.notesScope &&
          typeof state.notesScope === "object" &&
          typeof (state.notesScope as NotesScope).storeId !== "undefined"
            ? {
                uid:
                  typeof (state.notesScope as NotesScope).uid === "string"
                    ? (state.notesScope as NotesScope).uid
                    : null,
                storeId:
                  typeof (state.notesScope as NotesScope).storeId === "string"
                    ? (state.notesScope as NotesScope).storeId
                    : null,
              }
            : null,
      };
    },
    CHECKOUT_EMPTY,
  );
}

function nonEmptyGuestDraft(current: CheckoutState): Partial<ScopedCheckout> {
  const patch: Partial<ScopedCheckout> = {};
  // Never let a field the guest simply left blank erase a value the account
  // already had saved (the handoff is additive, not a whole-draft replace).
  if (current.orderNotes !== "" || current.legacyOrderNotes !== "") {
    patch.orderNotes = current.orderNotes;
    patch.legacyOrderNotes = current.legacyOrderNotes;
  }
  if (current.deliveryInstructions !== "") {
    patch.deliveryInstructions = current.deliveryInstructions;
  }
  if (current.pickupInstructions !== "") {
    patch.pickupInstructions = current.pickupInstructions;
  }
  if (current.diningNotes !== "") patch.diningNotes = current.diningNotes;
  if (current.tableNumber !== "") patch.tableNumber = current.tableNumber;
  if (current.tipAmount > 0) patch.tipAmount = current.tipAmount;
  return patch;
}

let hasObservedAuthUid = false;
onAuthUidChange((uid) => {
  const initialObservation = !hasObservedAuthUid;
  hasObservedAuthUid = true;
  // Bootstrap's first guest snapshot is not a draft transition. The root
  // rehydrates the guest row AFTER bootstrap; writing CHECKOUT_EMPTY here
  // would persist an empty row first and wipe the customer's saved notes.
  if (initialObservation && uid === null) return;
  useCheckoutStore.setState((current) => {
    // Guest → signed-in mid-flow (the checkout QuickAuthSheet): only a draft
    // whose field setter ran in THIS runtime (lastNotesAuthorUid === null) may
    // carry. A cold-start rehydrated guest row also has `notesScope.uid ===
    // null` but proves nothing about authorship, so it must never overwrite
    // the signing-in account's saved fields.
    const liveGuestDraft = lastNotesAuthorUid === null;
    const keepGuestDraft = liveGuestDraft && uid !== null;
    lastNotesAuthorUid = uid !== null ? uid : undefined;
    const incoming = initialObservation && uid === null ? CHECKOUT_EMPTY : readCheckoutScope(uid);
    // Preserve the outlet that authored the fields so the later
    // bindNotesScope(uid, storeId) can detect an outlet change and clear
    // table/instructions. The previous account's persisted outlet is used on
    // an account switch; the live guest outlet wins on a guest handoff.
    const priorStoreId = keepGuestDraft
      ? (current.notesScope?.storeId ?? null)
      : (incoming.notesScope?.storeId ?? null);
    const incomingStoreId = incoming.notesScope?.storeId ?? null;
    // The account's saved outlet-bound fields belong to its saved outlet. If a
    // guest is signing in at a different outlet, do not merge the account's
    // table/instructions/notes into this outlet's draft.
    const crossOutletGuestHandoff =
      keepGuestDraft &&
      incomingStoreId !== null &&
      priorStoreId !== null &&
      incomingStoreId !== priorStoreId;
    const handoffBase = crossOutletGuestHandoff
      ? {
          ...incoming,
          orderNotes: "",
          legacyOrderNotes: "",
          deliveryInstructions: "",
          pickupInstructions: "",
          diningNotes: "",
          tableNumber: "",
        }
      : incoming;
    const nextNotesScope: NotesScope | null =
      uid === null ? incoming.notesScope : priorStoreId ? { uid, storeId: priorStoreId } : null;
    return {
      ...handoffBase,
      ...(keepGuestDraft ? nonEmptyGuestDraft(current) : {}),
      notesScope: nextNotesScope,
      // A new identity is a new quote generation: the previous account's
      // ready quote (its deliveryQuoteId is bound to that uid server-side)
      // must never be shown or paid under this one, and a pre-switch
      // in-flight answer must fail both fences when it lands.
      checkoutFees: INITIAL_CHECKOUT_FEES,
      feesKey: null,
      feesRequestSeq: (current.feesRequestSeq ?? 0) + 1,
      // A new identity is a new draft generation: an in-flight order from the
      // previous account must not clear what this one is writing.
      notesRevision: (current.notesRevision ?? 0) + 1,
    };
  });
});
