import { readFileSync } from "fs";
import { resolve } from "path";
import { describe, it, beforeAll, afterAll, beforeEach, expect } from "vitest";
import {
  initializeTestEnvironment,
  type RulesTestEnvironment,
  assertFails,
  assertSucceeds,
} from "@firebase/rules-unit-testing";
import { doc, setDoc, updateDoc } from "firebase/firestore";

/**
 * G4 (session 20261129, rules verification): a staff close must not be
 * reopenable by a CLIENT, in one step or two.
 *
 * Cycle 11 added the close clamp: while `storeStatusOverride` is true a client
 * may not announce "open", and may not delete the document. But nothing stopped
 * a client from CHANGING THE MARKER ITSELF. Two ordinary saves did it:
 *
 *   1. update the branch/store with `storeStatusOverride: false` (and leave the
 *      status alone, so the clamp predicate never fires);
 *   2. update again with "open" - the close is no longer in force.
 *
 * The partner app is the only client that writes these documents and it echoes
 * the value it already holds ("pass the whole doc so a surge save cannot reopen
 * a closed store"), so the legitimate save must keep working: the rules require
 * the marker to be UNCHANGED, not absent. Only the server route
 * (`setStaffStoreStatus` / `resolveStoreWrite`, Admin SDK) stamps or clears it.
 */

const PROJECT_ID = "burgonomics-test-rules";
const RULES_PATH = resolve(__dirname, "../../firestore.rules");

const BRANCH = "branch_01";
const STORE = "store_01";
const STAFF_UID = "staff_branch_01";
const BRAND_UID = "brand_owner_1";

let env: RulesTestEnvironment;

beforeAll(async () => {
  env = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: { rules: readFileSync(RULES_PATH, "utf8") },
  });
});

afterAll(async () => {
  if (env) await env.cleanup();
});

beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, "admins", STAFF_UID), {
      role: "branch_owner",
      branchId: BRANCH,
      email: "staff@fixture.test",
    });
    await setDoc(doc(db, "admins", BRAND_UID), {
      role: "brand_owner",
      email: "brand@fixture.test",
    });
    await setDoc(doc(db, "users", STAFF_UID), { role: "branch_owner", active: true });
    await setDoc(doc(db, "users", BRAND_UID), { role: "brand_owner", active: true });
    // A branch the kitchen closed: marker true, gate closed.
    await setDoc(doc(db, "branches", BRANCH), {
      name: "Adajan",
      city: "Surat",
      partnerBranchId: BRANCH,
      storeStatusOverride: true,
      acceptingOrdersStatus: "closed",
    });
    // Its customer storefront, closed by the same server call (marker present).
    await setDoc(doc(db, "stores", STORE), {
      id: STORE,
      name: "Adajan",
      isOpen: false,
      storeStatusOverride: true,
      partnerBranchId: BRANCH,
      branchId: BRANCH,
      lat: 21.2,
      lng: 72.8,
    });
    await setDoc(doc(db, "admin_stores", STORE), {
      id: STORE,
      title: "Adajan",
      branchId: BRANCH,
      isOpen: false,
      storeStatusOverride: true,
    });
  });
});

const staffDb = () => env.authenticatedContext(STAFF_UID, { role: "branch_owner" }).firestore();
const brandDb = () => env.authenticatedContext(BRAND_UID, { role: "brand_owner" }).firestore();

describe("the staff-close marker cannot be changed by a client", () => {
  it("DENIES step 1 of the two-step branch reopen (clearing the marker)", async () => {
    await assertFails(
      updateDoc(doc(staffDb(), "branches", BRANCH), { storeStatusOverride: false }),
    );
    await assertFails(
      updateDoc(doc(brandDb(), "branches", BRANCH), { storeStatusOverride: false }),
    );
  });

  it("still ALLOWS an ordinary branch save that echoes the marker", async () => {
    await assertSucceeds(
      updateDoc(doc(staffDb(), "branches", BRANCH), {
        name: "Adajan West",
        storeStatusOverride: true,
      }),
    );
    // Echoing the value while the close is in force must not open the gate either.
    await assertFails(
      updateDoc(doc(staffDb(), "branches", BRANCH), {
        acceptingOrdersStatus: "open",
        storeStatusOverride: true,
      }),
    );
  });

  it("DENIES clearing the marker on the storefront", async () => {
    await assertFails(updateDoc(doc(brandDb(), "stores", STORE), { storeStatusOverride: false }));
  });

  it("still ALLOWS an ordinary storefront save that echoes the marker while closed", async () => {
    await assertSucceeds(
      updateDoc(doc(brandDb(), "stores", STORE), {
        name: "Adajan West",
        storeStatusOverride: true,
      }),
    );
    await assertFails(
      updateDoc(doc(brandDb(), "stores", STORE), { isOpen: true, storeStatusOverride: true }),
    );
  });

  it("DENIES creating a branch or storefront that is born with the close marker", async () => {
    await assertFails(
      setDoc(doc(brandDb(), "branches", "branch_new"), {
        name: "New",
        storeStatusOverride: true,
        acceptingOrdersStatus: "closed",
      }),
    );
    await assertFails(
      setDoc(doc(brandDb(), "stores", "store_new"), {
        id: "store_new",
        name: "New",
        isOpen: false,
        storeStatusOverride: true,
        lat: 21.2,
        lng: 72.8,
      }),
    );
  });
});
