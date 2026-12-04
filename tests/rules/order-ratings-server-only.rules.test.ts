import { readFileSync } from "fs";
import { describe, it, beforeAll, afterAll, beforeEach, expect } from "vitest";
import {
  initializeTestEnvironment,
  RulesTestEnvironment,
  assertFails,
  assertSucceeds,
} from "@firebase/rules-unit-testing";
import { doc, getDoc, setDoc, updateDoc, deleteDoc, collection, getDocs } from "firebase/firestore";

/**
 * Order ratings are SERVER-ONLY.
 *
 * The store is the single source of truth for customer ratings (previously they
 * lived only in the customer's localStorage). The ONLY writer is
 * POST /orders/rate in the Cloud Functions backend, through the Admin SDK,
 * which bypasses rules. `order_ratings/{orderId}` therefore has no client lane
 * at all: not the customer who owns the order, not a brand admin, not a guest.
 *
 * If a client read/write lane is ever added on purpose, it must land in the
 * rules AND replace the matching assertion here - `if false` is an explicit
 * tripwire, and allows are additive, so this suite is also the check that no
 * other `order_ratings` match block has quietly opened one.
 *
 * Backend contract (functions/src/modules/orders/orderRating.ts):
 *   { orderId, uid, stars, tags, comment?, branchId, storeId, createdAt, updatedAt }
 */

const PROJECT_ID = "burgonomics-test-rules";
const EMULATOR_PORT = Number(process.env.FIRESTORE_EMULATOR_PORT ?? 8080);

const OWNER_UID = "rating_owner_u1";
const RATING_ID = "ord_rated_1";

const ROLE_ACTORS: Array<{ label: string; uid: string; unauthenticated?: boolean }> = [
  { label: "brand_owner", uid: "brand_owner_1" },
  { label: "developer", uid: "developer_1" },
  { label: "support", uid: "support_1" },
  { label: "order owner (customer)", uid: OWNER_UID },
  { label: "anonymous", uid: "anon", unauthenticated: true },
];

describe("Firestore Security Rules — order_ratings is server-only", () => {
  let testEnv: RulesTestEnvironment | null = null;
  let emulatorAvailable = false;

  beforeAll(async () => {
    try {
      testEnv = await initializeTestEnvironment({
        projectId: PROJECT_ID,
        firestore: {
          rules: readFileSync("firestore.rules", "utf8"),
          host: "127.0.0.1",
          port: EMULATOR_PORT,
        },
      });
      emulatorAvailable = true;
    } catch {
      console.warn(
        `Firestore Emulator is not running on 127.0.0.1:${EMULATOR_PORT}. Skipping order-rating rules tests.`,
      );
      emulatorAvailable = false;
    }
  });

  afterAll(async () => {
    if (testEnv) await testEnv.cleanup();
  });

  beforeEach(async (context) => {
    if (!emulatorAvailable || !testEnv) {
      if (process.env.CI === "true") {
        throw new Error("Firestore emulator unavailable in CI — the rules job must start it.");
      }
      context.skip();
      return;
    }

    await testEnv.clearFirestore();

    await testEnv.withSecurityRulesDisabled(async (writerContext) => {
      const db = writerContext.firestore();

      // F06: staff authorization is fail-closed on `users/{uid}.active`, so
      // every privileged fixture needs an ACTIVE profile document.
      for (const [uid, role] of [
        ["brand_owner_1", "brand_owner"],
        ["developer_1", "developer"],
        ["support_1", "support"],
      ] as const) {
        await setDoc(doc(db, "admins", uid), { email: `${role}@burgonomics.com`, role });
        await setDoc(doc(db, "users", uid), { role, active: true });
      }
      await setDoc(doc(db, "users", OWNER_UID), { fullName: "Rating Owner" });

      // An order the OWNER legitimately owns, and the server-written rating.
      await setDoc(doc(db, "orders", RATING_ID), {
        customerId: OWNER_UID,
        userId: OWNER_UID,
        branchId: "branch_1",
        status: { code: "DELIVERED", terminal: true },
      });
      await setDoc(doc(db, "order_ratings", RATING_ID), {
        orderId: RATING_ID,
        uid: OWNER_UID,
        stars: 5,
        tags: ["Hot & Fresh"],
        comment: "great",
        branchId: "branch_1",
        storeId: "store_1",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
    });
  });

  function databaseFor(actor: { uid: string; unauthenticated?: boolean }) {
    if (!testEnv) throw new Error("testEnv missing");
    if (actor.unauthenticated) return testEnv.unauthenticatedContext().firestore();
    return testEnv.authenticatedContext(actor.uid).firestore();
  }

  it(
    "every role is denied READ on a rating, including the order's own customer",
    { timeout: 120000 },
    async () => {
      for (const actor of ROLE_ACTORS) {
        const db = databaseFor(actor);
        await assertFails(
          getDoc(doc(db, "order_ratings", RATING_ID)),
          `ROLE=${actor.label} must not read order_ratings/${RATING_ID}`,
        );
        await assertFails(
          getDocs(collection(db, "order_ratings")),
          `ROLE=${actor.label} must not list order_ratings`,
        );
      }
    },
  );

  it(
    "every role is denied CREATE — no client can invent a rating",
    { timeout: 120000 },
    async () => {
      for (const actor of ROLE_ACTORS) {
        const db = databaseFor(actor);
        await assertFails(
          setDoc(doc(db, "order_ratings", "ord_forged"), {
            orderId: "ord_forged",
            uid: actor.uid,
            stars: 1,
            tags: [],
            branchId: "branch_1",
            storeId: "store_1",
          }),
          `ROLE=${actor.label} must not create a rating`,
        );
      }
    },
  );

  it(
    "every role is denied UPDATE and DELETE on an existing rating",
    { timeout: 120000 },
    async () => {
      for (const actor of ROLE_ACTORS) {
        const db = databaseFor(actor);
        await assertFails(
          updateDoc(doc(db, "order_ratings", RATING_ID), { stars: 1 }),
          `ROLE=${actor.label} must not re-score a stored rating`,
        );
        await assertFails(
          deleteDoc(doc(db, "order_ratings", RATING_ID)),
          `ROLE=${actor.label} must not delete a stored rating`,
        );
      }
    },
  );

  it("the tripwire is an EXPLICIT deny block, not merely the default fallback", () => {
    // Default-deny alone cannot be distinguished from "someone deleted the
    // block" by a client request - every denial above would still pass against
    // a rules file that never mentions order_ratings. Pin the block itself so
    // the guardrail is reviewable and its removal is red.
    const rules = readFileSync("firestore.rules", "utf8");
    expect(rules).toMatch(
      /match\s+\/order_ratings\/\{orderId\}\s*\{\s*allow\s+read,\s*write:\s*if\s+false;\s*\}/,
    );
    // And it must be the ONLY block for the collection (allows are additive).
    expect(rules.match(/match\s+\/order_ratings\//g) ?? []).toHaveLength(1);
  });

  it("the server-written document still reads back with rules bypassed", async () => {
    if (!testEnv) throw new Error("testEnv missing");
    await testEnv.withSecurityRulesDisabled(async (writerContext) => {
      const snap = await getDoc(doc(writerContext.firestore(), "order_ratings", RATING_ID));
      expect(snap.exists()).toBe(true);
      expect(snap.data()).toMatchObject({ uid: OWNER_UID, stars: 5 });
    });
  });

  it("the customer's own order document keeps its existing read contract (no cascade)", async () => {
    // The tripwire must not empty out the order_ratings match in a way that
    // trips the order read the customer app depends on.
    if (!testEnv) throw new Error("testEnv missing");
    const ownerDb = testEnv.authenticatedContext(OWNER_UID).firestore();
    await assertSucceeds(getDoc(doc(ownerDb, "orders", RATING_ID)));
  });
});
