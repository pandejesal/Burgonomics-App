import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from "@firebase/rules-unit-testing";
import {
  Timestamp,
  collection,
  doc,
  getDoc,
  getDocs,
  serverTimestamp,
  setDoc,
  updateDoc,
} from "firebase/firestore";

/**
 * sec/rules-branch-customer-gate.
 *
 * Two client privileges that no app flow uses:
 *
 *  1. `branches` update was a DENYLIST that omitted `active`/`status`, so a
 *     branch_owner token could PATCH `{active: true}` and reopen an outlet
 *     without POST /stores/setOperatingStatus. The backend CONSUMES `active`
 *     (settlementMath franchise-fee applicability, resolveStoreWrite closure,
 *     POS sync membership), and branchReopenOnUpdate() only clamps
 *     `acceptingOrdersStatus`, so a flip underneath a closed outlet sailed
 *     through every earlier conjunct.
 *  2. `customers` update granted isBrandOwner() an UNMASKED write, so a brand
 *     client could rewrite `grillCoins`/`loyaltyPoints` with no
 *     `coin_transactions` ledger row.
 *
 * Plus the ticket-timeline server-only fix and the server-only tripwires.
 *
 * The deployed rules live in the backend monorepo; this repo's `firestore.rules`
 * is a mirror. CI checks out the deployed file and points CANDIDATE_RULES_PATH at
 * it, so the hash assertion below proves this suite runs the shipped bytes and
 * fails when the mirror drifts. Cross-repo equality with the partner checkout is
 * NOT asserted here - a repository cannot see its siblings, and CI checks out
 * each separately. That guard lives in the monorepo drift check
 * (scripts/firestore-rules-drift.mjs + its CI job).
 */

const projectId = "burgonomics-test-rules";
const mirrorRulesPath = resolve(__dirname, "../../firestore.rules");
// Same defaulting as the sibling rules suites: without a candidate checked out,
// the mirror is both sides of the comparison rather than an ENOENT outside the
// repository.
const candidateRulesPath = process.env.CANDIDATE_RULES_PATH ?? mirrorRulesPath;
const hash = (value: Buffer) => createHash("sha256").update(value).digest("hex");

const STAFF_UID = "branch_owner_1";
const BRAND_UID = "brand_owner_1";
const CUSTOMER_UID = "cust_100";
// Three gate shapes. GATE_IDS[0] is also the branch the menu/ticket fixtures
// hang off, i.e. the outlet this operator owns.
const GATE_IDS = ["gate_open", "gate_closed", "gate_launch"];
const BRANCH = GATE_IDS[0];

describe("branch gate, customer ledger and ticket history privileges", () => {
  let environment: RulesTestEnvironment;

  beforeAll(async () => {
    const canonical = readFileSync(candidateRulesPath);
    // The file this suite runs against must be byte-identical to the mirror, and
    // (in CI) to the deployed copy CI checked out. One assertion, no sibling repo.
    expect(hash(readFileSync(mirrorRulesPath))).toBe(hash(canonical));
    environment = await initializeTestEnvironment({
      projectId,
      firestore: {
        rules: canonical.toString("utf8"),
        host: "127.0.0.1",
        port: Number(process.env.FIRESTORE_EMULATOR_PORT ?? 8080),
      },
    });
  });

  afterAll(async () => {
    if (environment) await environment.cleanup();
  });

  beforeEach(async () => {
    await environment.clearFirestore();
    await environment.withSecurityRulesDisabled(async (context) => {
      const db = context.firestore();
      await Promise.all([
        // F06: authorization is fail-closed on `users/{uid}.active`.
        // ownsBranch is registry-only: this row's branchIds (and the legacy
        // singular branchId) are the scope authority. The token's branchIds
        // claim is never consulted for scope.
        setDoc(doc(db, "admins", STAFF_UID), {
          role: "branch_owner",
          branchId: GATE_IDS[0],
          branchIds: GATE_IDS,
        }),
        setDoc(doc(db, "users", STAFF_UID), {
          role: "branch_owner",
          active: true,
          branchIds: GATE_IDS,
        }),
        setDoc(doc(db, "admins", BRAND_UID), { role: "brand_owner" }),
        setDoc(doc(db, "users", BRAND_UID), { role: "brand_owner", active: true }),
        // Three outlet shapes. `active`/`status` only appear in a diff when the
        // patch actually CHANGES them (a no-op write is not a change, which is
        // why the denied cases below each get an outlet seeded opposite).
        setDoc(doc(db, "branches", "gate_open"), {
          name: "Gate Open",
          city: "Surat",
          active: true,
          status: "active",
        }),
        setDoc(doc(db, "branches", "gate_closed"), {
          name: "Gate Closed",
          city: "Surat",
          active: false,
          status: "inactive",
        }),
        setDoc(doc(db, "branches", "gate_launch"), {
          name: "Gate Launch",
          city: "Surat",
          active: false,
          status: "paused",
        }),
        setDoc(doc(db, "customers", CUSTOMER_UID), {
          customerId: CUSTOMER_UID,
          fullName: "Rahul Patel",
          phone: "+919876543210",
          loyaltyPoints: 250,
          grillCoins: 40,
        }),
        setDoc(doc(db, "menu", BRANCH, "items", "item_1"), {
          name: "Hero Burger",
          description: "Double patty",
          price: 299,
          petpoojaItemId: "POS-1",
          inStock: true,
        }),
        setDoc(doc(db, "support_tickets", "ticket_resolved"), {
          ticketNumber: "T-1",
          branchId: BRANCH,
          customerId: "cust_other",
          status: "resolved",
          timeline: [
            { action: "ticket_created", actorRole: "customer" },
            { action: "ticket_resolved", actorRole: "branch_owner" },
          ],
          updatedAt: Timestamp.fromMillis(1_700_000_000_000),
        }),
        setDoc(doc(db, "support_tickets", "ticket_open"), {
          ticketNumber: "T-2",
          branchId: BRANCH,
          customerId: "cust_other",
          status: "open",
          timeline: [{ action: "ticket_created", actorRole: "customer" }],
          updatedAt: Timestamp.fromMillis(1_700_000_000_000),
        }),
        setDoc(doc(db, "settlement_payments", `${BRANCH}_2026-11`), {
          branchId: BRANCH,
          monthKey: "2026-11",
          netPaidPaise: 100000,
        }),
        setDoc(doc(db, "petpooja_store_status_events", "ss_restid_1"), {
          restId: "restid_1",
          status: "closed",
        }),
      ]);
    });
  });

  const staffDb = () =>
    environment
      .authenticatedContext(STAFF_UID, { role: "branch_owner", branchIds: GATE_IDS })
      .firestore();
  const brandDb = () =>
    environment.authenticatedContext(BRAND_UID, { role: "brand_owner" }).firestore();

  describe("branches: the customer gate is server-owned", () => {
    it("DENIES a branch owner opening a closed outlet with {active:true}", async () => {
      await assertFails(updateDoc(doc(staffDb(), "branches", "gate_closed"), { active: true }));
      // The brand arm is bound by the same top-level guard.
      await assertFails(updateDoc(doc(brandDb(), "branches", "gate_closed"), { active: true }));
    });

    it("DENIES a branch owner closing a live outlet with {active:false}", async () => {
      await assertFails(updateDoc(doc(staffDb(), "branches", "gate_open"), { active: false }));
    });

    it("DENIES a status transition INTO the gate mirror 'active'", async () => {
      await assertFails(updateDoc(doc(staffDb(), "branches", "gate_launch"), { status: "active" }));
    });

    it("DENIES a status transition INTO the gate mirror 'inactive'", async () => {
      await assertFails(
        updateDoc(doc(staffDb(), "branches", "gate_launch"), { status: "inactive" }),
      );
    });

    // sec/rules-status-timeline: the guard is an ALLOWLIST, not a denylist of
    // 'active'/'inactive'. Backend consumers normalise with
    // `.trim().toLowerCase()` (settlementMath.ts:189-194 treats 'inactive' and
    // 'closed' as fee-inapplicable; item86ingSync.ts:1554-1560 reports the POS
    // closed on 'paused'/'inactive'), so a case or spacing variant of a gate
    // mirror moved the fee decision while the literal comparison passed.
    // Seeded `gate_open.status = 'active'`, so every value below is a real diff.
    for (const variant of ["ACTIVE", "INACTIVE", " closed ", "open", "draft", ""]) {
      it(`DENIES the non-lifecycle status ${JSON.stringify(variant)} on a client write`, async () => {
        await assertFails(updateDoc(doc(staffDb(), "branches", "gate_open"), { status: variant }));
        // The brand arm is bound by the same top-level guard.
        await assertFails(updateDoc(doc(brandDb(), "branches", "gate_open"), { status: variant }));
      });
    }

    it("ALLOWS the lifecycle status 'coming_soon' on a launch outlet", async () => {
      await assertSucceeds(
        updateDoc(doc(staffDb(), "branches", "gate_launch"), { status: "coming_soon" }),
      );
    });

    it("ALLOWS the lifecycle status 'paused'", async () => {
      // gate_open holds 'active', so this is a real transition onto an
      // allowlisted lifecycle value, not a no-op write.
      await assertSucceeds(
        updateDoc(doc(staffDb(), "branches", "gate_open"), { status: "paused" }),
      );
    });

    it("ALLOWS an ordinary branch field update", async () => {
      await assertSucceeds(
        updateDoc(doc(staffDb(), "branches", "gate_open"), { name: "Renamed Outlet" }),
      );
    });

    // Review-5 finding 6: SEC-11 secret identifiers may not be re-planted on
    // the operator-readable branch document. The denylist is top-level and now
    // binds BOTH client arms; the server writes these through branch_secrets.
    it("DENIES SEC-11 secret keys on branch updates from both brand and branch clients", async () => {
      const secrets = [
        { razorpayAccountId: "acct_live_x" },
        { petpooja: { apiKey: "secret" } },
        { petpoojaStoreId: "store_secret" },
        { restIDs: ["restid_1"] },
      ];
      for (const secret of secrets) {
        await assertFails(updateDoc(doc(brandDb(), "branches", "gate_open"), secret));
        await assertFails(updateDoc(doc(staffDb(), "branches", "gate_open"), secret));
      }
      // Commercial terms stay brand-writable: the denylist is scoped to the
      // secrets, not to every field the brand console edits.
      await assertSucceeds(updateDoc(doc(brandDb(), "branches", "gate_open"), { monthlyFee: 999 }));
    });
  });

  describe("customers: brand writes are masked against the server-owned ledger", () => {
    it("DENIES a brand owner minting grillCoins", async () => {
      const target = doc(brandDb(), "customers", CUSTOMER_UID);
      await assertFails(updateDoc(target, { grillCoins: 99999 }));
      await assertFails(updateDoc(target, { loyaltyPoints: 99999 }));
      const stored = await assertSucceeds(getDoc(doc(brandDb(), "customers", CUSTOMER_UID)));
      expect(stored.data()?.grillCoins).toBe(40);
      expect(stored.data()?.loyaltyPoints).toBe(250);
    });

    it("DENIES a brand owner planting role/claim projections", async () => {
      await assertFails(
        updateDoc(doc(brandDb(), "customers", CUSTOMER_UID), { role: "brand_owner" }),
      );
      await assertFails(updateDoc(doc(brandDb(), "customers", CUSTOMER_UID), { isAdmin: true }));
    });

    it("ALLOWS a benign brand profile update", async () => {
      await assertSucceeds(
        updateDoc(doc(brandDb(), "customers", CUSTOMER_UID), { fullName: "Rahul P." }),
      );
    });
  });

  describe("server-only ledgers have no client read at any role", () => {
    for (const collectionName of ["settlement_payments", "petpooja_store_status_events"]) {
      it(`DENIES brand and branch reads of ${collectionName}`, async () => {
        const id = collectionName === "settlement_payments" ? `${BRANCH}_2026-11` : "ss_restid_1";
        await assertFails(getDoc(doc(brandDb(), collectionName, id)));
        await assertFails(getDoc(doc(staffDb(), collectionName, id)));
        // A collection query must not be a way around the document deny either.
        await assertFails(getDocs(collection(brandDb(), collectionName)));
      });
    }
  });

  describe("menu/{branchId}/items: operational writes only", () => {
    it("DENIES a branch owner re-pricing a synced item", async () => {
      await assertFails(updateDoc(doc(staffDb(), "menu", BRANCH, "items", "item_1"), { price: 1 }));
      await assertFails(
        updateDoc(doc(staffDb(), "menu", BRANCH, "items", "item_1"), {
          petpoojaItemId: "POS-OTHER",
        }),
      );
      // Parity with `products`: discount/margin and stock-push fields are
      // server-owned on the legacy mirror too.
      await assertFails(
        updateDoc(doc(staffDb(), "menu", BRANCH, "items", "item_1"), { compareAtPrice: 499 }),
      );
      await assertFails(
        updateDoc(doc(staffDb(), "menu", BRANCH, "items", "item_1"), { discountPercentage: 90 }),
      );
      await assertFails(
        updateDoc(doc(staffDb(), "menu", BRANCH, "items", "item_1"), { costPrice: 1 }),
      );
      await assertFails(
        updateDoc(doc(staffDb(), "menu", BRANCH, "items", "item_1"), { stockVersion: 999 }),
      );
      await assertFails(
        updateDoc(doc(staffDb(), "menu", BRANCH, "items", "item_1"), {
          stockPushClaim: { by: "forged" },
        }),
      );
    });

    it("ALLOWS a branch owner 86-ing an item", async () => {
      await assertSucceeds(
        updateDoc(doc(staffDb(), "menu", BRANCH, "items", "item_1"), { inStock: false }),
      );
    });
  });

  describe("tickets: timeline is server-only and frozen once resolved", () => {
    it("DENIES emptying the timeline of a resolved ticket", async () => {
      await assertFails(
        updateDoc(doc(staffDb(), "support_tickets", "ticket_resolved"), { timeline: [] }),
      );
    });

    it("ALLOWS a benign resolved-ticket update", async () => {
      // updatedAt is pinned to request.time: a client must write the server
      // sentinel, not Timestamp.now() (its local clock).
      await assertSucceeds(
        updateDoc(doc(staffDb(), "support_tickets", "ticket_resolved"), {
          updatedAt: serverTimestamp(),
        }),
      );
    });

    // sec/rules-status-timeline: the old guard was `after.size() >= before.size()
    // && after.hasAll(before)` - set membership over a list, not order or
    // provenance. Appending, reordering, back-dating and duplicate-replacing all
    // kept every stored value, so a client owned the incident audit trail. The
    // server route (POST /tickets/message -> tickets.service.ts arrayUnion,
    // Admin SDK) is the only timeline writer, so `timeline` is out of the client
    // mask entirely and ANY change to it is refused.
    it("DENIES an APPEND to an open ticket's timeline", async () => {
      await assertFails(
        updateDoc(doc(staffDb(), "support_tickets", "ticket_open"), {
          timeline: [
            { action: "ticket_created", actorRole: "customer" },
            { action: "ticket_message", actorRole: "branch_owner" },
          ],
        }),
      );
    });

    it("DENIES a REORDER of an open ticket's timeline", async () => {
      // Seed a two-entry trail, then write the same members in the other order:
      // `after.hasAll(before)` was true, so the old guard allowed this.
      await environment.withSecurityRulesDisabled(async (context) => {
        await setDoc(doc(context.firestore(), "support_tickets", "ticket_open"), {
          ticketNumber: "T-2",
          branchId: BRANCH,
          customerId: "cust_other",
          status: "open",
          timeline: [
            { action: "ticket_created", actorRole: "customer" },
            { action: "ticket_message", actorRole: "customer" },
          ],
          updatedAt: Timestamp.fromMillis(1_700_000_000_000),
        });
      });
      await assertFails(
        updateDoc(doc(staffDb(), "support_tickets", "ticket_open"), {
          timeline: [
            { action: "ticket_message", actorRole: "customer" },
            { action: "ticket_created", actorRole: "customer" },
          ],
        }),
      );
    });

    it("DENIES PREPENDING a backdated entry to an open ticket's timeline", async () => {
      await assertFails(
        updateDoc(doc(staffDb(), "support_tickets", "ticket_open"), {
          timeline: [
            { action: "ticket_created", actorRole: "customer", at: Timestamp.fromMillis(1) },
            { action: "ticket_created", actorRole: "customer" },
          ],
        }),
      );
    });

    it("ALLOWS a benign non-timeline update on an open ticket", async () => {
      await assertSucceeds(
        updateDoc(doc(staffDb(), "support_tickets", "ticket_open"), {
          status: "in_progress",
          lastActivityAt: serverTimestamp(),
        }),
      );
    });

    it("ALLOWS the server (Admin SDK) path to append the timeline", async () => {
      // Rules are bypassed for the Admin SDK, which is how the /tickets/*
      // routes write: prove the guard above did not cut the only real writer.
      await environment.withSecurityRulesDisabled(async (context) => {
        await updateDoc(doc(context.firestore(), "support_tickets", "ticket_open"), {
          timeline: [
            { action: "ticket_created", actorRole: "customer" },
            { action: "ticket_message", actorRole: "branch_owner" },
          ],
        });
      });
    });
  });
});
