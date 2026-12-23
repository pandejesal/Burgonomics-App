/**
 * AddressService — CRUD over the signed-in customer's Firestore subcollection:
 *   users/{uid}/addresses            → list
 *   users/{uid}/addresses/{id}       → create / update / remove
 *   users/{uid}/addresses/{id}       → setDefault (batch: clear old default)
 *
 * There is no `/v1/addresses` REST route; the old header described a backend
 * that was never built. Every mutation is an account-scoped Firestore write.
 *
 * Persistence contract (repair R02, audit 02 F9/F11):
 *  - Every mutation returns an explicit typed failure instead of a false
 *    success: `AUTH_REQUIRED` when there is no signed-in user (the old code
 *    silently skipped the remote half and still returned `ok`), and
 *    `WRITE_FAILED` / `NOT_FOUND` when Firestore rejects the write (the old
 *    code caught, warned, and returned `ok`). `AddressRepository` mirrors a
 *    result into the local store only when `success === true`, so a failed
 *    or skipped remote save can no longer commit local state.
 *  - `setDefault` on an id that does not exist server-side fails with
 *    `NOT_FOUND` BEFORE the batch commits, so existing server defaults are
 *    never cleared by a no-op request (F11).
 *  - Raw exception text is logged for telemetry only; customers see the
 *    curated message (P1-8 `core/errors/userMessages`).
 *  - Reads: `list()` is the remote read path behind `AddressRepository.hydrate()`,
 *    which the profile-addresses and checkout routes call on mount — see the
 *    repository header for that documented hydration path.
 *
 * State is held inside the addressStore; this file performs the Firestore
 * writes and mirrors the validated result back through the repository.
 */
import { fail, ok, type ApiFailure, type ApiResult } from "@/core/network/http";
import { IDENTITY_CHANGED_MESSAGE, identityMismatch } from "@/features/auth/utils/identityFence";
import type { Address, AddressInput } from "@/features/addresses/models";
import { INDIAN_MOBILE_RE, sanitizePhone } from "@/features/auth/utils/validators";

/** Failure codes this service emits (`ApiFailure.error.code`). */
export type AddressServiceErrorCode =
  | "AUTH_REQUIRED"
  // The SDK account and this tab's scoped account disagree (another tab signed
  // in): nothing may be read or written for either.
  | "AUTH_CHANGED"
  | "INVALID_ADDRESS"
  | "NOT_FOUND"
  | "WRITE_FAILED";

/** Signed-out mutation copy — mutations are account-scoped writes. */
const SIGN_IN_MSG = "Please sign in to manage your saved addresses.";
/** Target id absent from the server collection (F11). */
const NOT_FOUND_MSG = "That address is no longer in your saved addresses.";

/** Typed wrapper so no call site can emit an unlisted code. */
function failWith(code: AddressServiceErrorCode, message: string, retryable = false): ApiFailure {
  return fail(code, message, retryable);
}

/**
 * Map a caught Firestore error to a typed failure.
 * `not-found` means the document does not exist server-side (a retry cannot
 * help) → `NOT_FOUND`; anything else (offline, rules rejection, quota) is a
 * write failure → `WRITE_FAILED`, retryable. The raw error never leaves
 * this function.
 */
/**
 * Last segment of a Firestore error code. Real SDK errors carry the
 * service-prefixed form (`firestore/not-found`); comparing the raw string
 * against bare `not-found` silently missed every genuine NOT_FOUND and
 * misreported it as a retryable WRITE_FAILED.
 */
function firestoreErrorCode(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code !== "string") return null;
  return code.split("/").pop()?.toLowerCase() ?? null;
}

function writeFailure(error: unknown, op: string, message: string): ApiFailure {
  console.warn(`Firestore address ${op} error:`, error);
  const code = firestoreErrorCode(error);
  if (code === "not-found" || code === "not_found") {
    return failWith("NOT_FOUND", NOT_FOUND_MSG);
  }
  if (code === "unauthenticated") {
    return failWith("AUTH_REQUIRED", SIGN_IN_MSG);
  }
  return failWith("WRITE_FAILED", message, true);
}

/**
 * Current user after Firebase Auth has restored any persisted session.
 * Mutations need the same guard `list()` already had: on a cold load a
 * signed-in customer's save/delete raced auth restore, read a null
 * currentUser, and failed AUTH_REQUIRED even though the session was about
 * to land. Older test doubles without the promise skip the wait.
 */
async function currentUserAfterAuthReady(auth: {
  currentUser: { uid: string } | null;
  authStateReady?: () => Promise<void>;
}): Promise<{ uid: string } | null> {
  if (typeof auth.authStateReady === "function") {
    await auth.authStateReady().catch(() => undefined);
  }
  return auth.currentUser;
}

/**
 * Shared create-path validation. Phone uses the same strict Indian
 * mobile rule as auth (first digit 6–9) so "0000000000", "1234567890"
 * and 5-series numbers fail closed here too.
 */
function validate(input: AddressInput): string | null {
  if (!input.line1?.trim()) return "Address line is required.";
  if (!input.city?.trim()) return "City is required.";
  if (!/^\d{6}$/.test(input.pincode ?? "")) return "Enter a valid 6-digit pincode.";
  if (input.contactPhone && !INDIAN_MOBILE_RE.test(sanitizePhone(input.contactPhone))) {
    return "Enter a valid 10-digit Indian mobile number.";
  }
  return null;
}

/**
 * Update-path validation — same rules as create, applied only to the
 * fields present in the patch. A present-but-invalid phone fails closed.
 */
function validatePatch(patch: Partial<AddressInput>): string | null {
  if (patch.line1 !== undefined && !patch.line1?.trim()) return "Address line is required.";
  if (patch.city !== undefined && !patch.city?.trim()) return "City is required.";
  if (patch.pincode !== undefined && !/^\d{6}$/.test(patch.pincode ?? "")) {
    return "Enter a valid 6-digit pincode.";
  }
  if (patch.contactPhone && !INDIAN_MOBILE_RE.test(sanitizePhone(patch.contactPhone))) {
    return "Enter a valid 10-digit Indian mobile number.";
  }
  return null;
}

let counter = 0;
/**
 * Collision-resistant id: prefer `crypto.randomUUID()` (Date.now+counter ids
 * collide across reloads/tabs in the same millisecond). The timestamp+counter
 * fallback keeps older runtimes without Web Crypto working.
 */
function nextId(): string {
  try {
    const cryptoObject = globalThis.crypto as Crypto | undefined;
    if (typeof cryptoObject?.randomUUID === "function") {
      return `addr_${cryptoObject.randomUUID()}`;
    }
  } catch {
    // Fall through to the timestamp/counter id below.
  }
  const randomPart = Math.random().toString(36).slice(2, 8);
  return `addr_${Date.now().toString(36)}_${(++counter).toString(36)}_${randomPart}`;
}

/**
 * Firestore rejects `undefined` field values (invalid-argument). Optional
 * address keys (customLabel/line2/landmark/lat/lng) are omitted rather than
 * passed as undefined so create/update write instead of throwing.
 */
function clean<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

/** Outcome of a verified default switch. */
type DefaultSwitchOutcome = "converged" | "target_missing" | "unconverged";

/** Bounded re-checks so a racing default-switch cannot spin forever. */
const DEFAULT_SWITCH_MAX_ATTEMPTS = 3;

/**
 * Exactly one address may be the default. Creating/updating one as default
 * used to leave the previous default in place (two defaults, and hydration
 * picked an arbitrary first row).
 *
 * Clearing siblings from a single snapshot could leave ZERO defaults: two
 * racing switches could each clear the other's target after the other had
 * committed. Each attempt now puts the sibling clears AND a re-assertion of
 * the target (`isDefault: true`) into ONE atomic batch — the last batch to
 * commit leaves its own target as the sole default — then re-reads to verify
 * convergence before returning. A target that vanished server-side aborts
 * before any batch commits, so existing defaults are never cleared by a
 * no-op request (F11).
 */
async function clearSiblingDefaults(uid: string, keepId: string): Promise<DefaultSwitchOutcome> {
  const { db } = await import("@/core/config/firebase");
  const { collection, getDocs, writeBatch } = await import("firebase/firestore");
  const colRef = collection(db, `users/${uid}/addresses`);

  for (let attempt = 0; attempt < DEFAULT_SWITCH_MAX_ATTEMPTS; attempt++) {
    const snap = await getDocs(colRef);
    const rows = snap.docs.map((row) => ({
      id: row.id,
      ref: row.ref,
      isDefault: row.data()?.isDefault === true,
    }));
    const target = rows.find((row) => row.id === keepId);
    if (!target) return "target_missing";
    const staleDefaults = rows.filter((row) => row.id !== keepId && row.isDefault);
    if (target.isDefault && staleDefaults.length === 0) return "converged";

    const batch = writeBatch(db);
    for (const stale of staleDefaults) {
      batch.update(stale.ref, { isDefault: false });
    }
    // Re-assert the target in the SAME atomic batch: a concurrent switch
    // that clears this target first can no longer leave zero defaults,
    // because whichever batch commits last sets its own target true.
    batch.update(target.ref, { isDefault: true });
    try {
      await batch.commit();
    } catch (error) {
      if (firestoreErrorCode(error) !== "not-found") throw error;
      // A row read above was deleted before the commit landed. The batch is
      // atomic, so nothing committed — re-read on the next attempt and
      // decide on fresh truth: `target_missing` if the target is gone, or
      // a retry without the vanished sibling instead of failing a switch
      // that can still converge.
      continue;
    }
  }

  // Final verification read after the last attempt's commit.
  const finalSnap = await getDocs(colRef);
  const finalRows = finalSnap.docs.map((row) => ({
    id: row.id,
    isDefault: row.data()?.isDefault === true,
  }));
  if (!finalRows.some((row) => row.id === keepId)) return "target_missing";
  const converged =
    finalRows.find((row) => row.id === keepId)?.isDefault === true &&
    finalRows.every((row) => row.id === keepId || !row.isDefault);
  return converged ? "converged" : "unconverged";
}

/**
 * Best-effort wrapper: the target create/update has already committed by the
 * time this runs, so a sibling-clear failure must not turn that success into
 * a reported failure. Log for telemetry and keep the committed result.
 */
async function clearSiblingDefaultsBestEffort(uid: string, keepId: string): Promise<void> {
  try {
    const outcome = await clearSiblingDefaults(uid, keepId);
    if (outcome !== "converged") {
      console.warn(
        `Firestore address sibling-default switch did not converge (${outcome}); ` +
          "create/update already committed, next save will re-verify the default.",
      );
    }
  } catch (error) {
    console.warn(
      "Firestore address sibling-default clear failed (create/update already committed):",
      error,
    );
  }
}

export const addressService = {
  async list(): Promise<ApiResult<Address[]>> {
    try {
      const { auth, db } = await import("@/core/config/firebase");
      const { collection, getDocs } = await import("firebase/firestore");
      // Persisted-session race: the store can load before Firebase Auth has
      // restored the user, which made a signed-in customer's saved addresses
      // look empty ("no saved address" at checkout). Wait for the first state
      // (guarded: older test doubles do not implement the promise).
      const user = await currentUserAfterAuthReady(auth);
      if (!user) return failWith("AUTH_REQUIRED", "Please sign in to view your saved addresses.");
      if (identityMismatch(user.uid)) return failWith("AUTH_CHANGED", IDENTITY_CHANGED_MESSAGE);

      const snap = await getDocs(collection(db, `users/${user.uid}/addresses`));
      const addresses: Address[] = [];
      snap.forEach((doc) => {
        // W11-R1-F4: the document ref id is the canonical row id. Rows written
        // from the console or migrated from another shape may carry no `id` in
        // the body at all, and AddressRepository drops id-less rows; keeping
        // the ref id (never a body id that disagrees with the document path)
        // makes those rows addressable by update/remove/setDefault.
        addresses.push({ ...(doc.data() as Address), id: doc.id });
      });
      return ok(addresses);
    } catch (error) {
      return writeFailure(error, "list", "We couldn't load your addresses. Please try again.");
    }
  },

  async create(input: AddressInput): Promise<ApiResult<Address>> {
    const err = validate(input);
    if (err) return failWith("INVALID_ADDRESS", err);

    try {
      const { auth, db } = await import("@/core/config/firebase");
      const { doc, setDoc } = await import("firebase/firestore");
      const user = await currentUserAfterAuthReady(auth);
      // Fail closed when signed out: a skipped remote write that still
      // reports success makes the repository commit a local-only row the
      // server never sees (and that is dropped at sign-in anyway).
      if (!user) return failWith("AUTH_REQUIRED", SIGN_IN_MSG);
      if (identityMismatch(user.uid)) return failWith("AUTH_CHANGED", IDENTITY_CHANGED_MESSAGE);

      const created: Address = {
        id: nextId(),
        isDefault: input.isDefault ?? false,
        ...input,
      };
      await setDoc(doc(db, `users/${user.uid}/addresses`, created.id), clean(created));
      if (created.isDefault) await clearSiblingDefaultsBestEffort(user.uid, created.id);
      return ok(created);
    } catch (error) {
      return writeFailure(error, "create", "We couldn't save your address. Please try again.");
    }
  },

  async update(id: string, patch: Partial<AddressInput>): Promise<ApiResult<Partial<Address>>> {
    const err = validatePatch(patch);
    if (err) return failWith("INVALID_ADDRESS", err);

    try {
      const { auth, db } = await import("@/core/config/firebase");
      const { doc, updateDoc, deleteField } = await import("firebase/firestore");
      const user = await currentUserAfterAuthReady(auth);
      if (!user) return failWith("AUTH_REQUIRED", SIGN_IN_MSG);
      if (identityMismatch(user.uid)) return failWith("AUTH_CHANGED", IDENTITY_CHANGED_MESSAGE);

      const deletion = deleteField();
      const payload: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(patch)) {
        payload[key] = value === undefined ? deletion : value;
      }
      await updateDoc(doc(db, `users/${user.uid}/addresses`, id), payload);
      // Exactly one default may exist. Without this, editing a non-default
      // address with "make default" checked left TWO defaults.
      if (patch.isDefault === true) await clearSiblingDefaultsBestEffort(user.uid, id);
      return ok({ id, ...patch });
    } catch (error) {
      return writeFailure(error, "update", "We couldn't update your address. Please try again.");
    }
  },

  async remove(id: string): Promise<ApiResult<{ id: string }>> {
    try {
      const { auth, db } = await import("@/core/config/firebase");
      const { doc, deleteDoc } = await import("firebase/firestore");
      const user = await currentUserAfterAuthReady(auth);
      if (!user) return failWith("AUTH_REQUIRED", SIGN_IN_MSG);
      if (identityMismatch(user.uid)) return failWith("AUTH_CHANGED", IDENTITY_CHANGED_MESSAGE);

      await deleteDoc(doc(db, `users/${user.uid}/addresses`, id));
      return ok({ id });
    } catch (error) {
      return writeFailure(error, "delete", "We couldn't delete your address. Please try again.");
    }
  },

  async setDefault(id: string): Promise<ApiResult<{ id: string }>> {
    try {
      const { auth } = await import("@/core/config/firebase");
      const user = await currentUserAfterAuthReady(auth);
      if (!user) return failWith("AUTH_REQUIRED", SIGN_IN_MSG);
      if (identityMismatch(user.uid)) return failWith("AUTH_CHANGED", IDENTITY_CHANGED_MESSAGE);

      // Verified switch (see clearSiblingDefaults): sibling clears and the
      // target re-assertion commit atomically, then a re-read confirms
      // exactly one default — a racing switch cannot leave zero defaults.
      // F11 is preserved: a target missing server-side returns
      // "target_missing" before any batch commits, so existing defaults
      // stay untouched.
      const outcome = await clearSiblingDefaults(user.uid, id);
      if (outcome === "target_missing") return failWith("NOT_FOUND", NOT_FOUND_MSG);
      if (outcome === "unconverged") {
        return failWith(
          "WRITE_FAILED",
          "We couldn't update your default address. Please try again.",
          true,
        );
      }
      return ok({ id });
    } catch (error) {
      return writeFailure(
        error,
        "setDefault",
        "We couldn't update your default address. Please try again.",
      );
    }
  },

  async listDeliveryInstructionPresets(): Promise<ApiResult<string[]>> {
    return ok([
      "Ring the bell",
      "Call on arrival",
      "Leave at the door",
      "Avoid contact",
      "Meet at the gate",
    ]);
  },
};
