import { readFileSync } from "fs";
import { describe, it, beforeAll, afterAll, beforeEach, expect } from "vitest";
import {
  initializeTestEnvironment,
  RulesTestEnvironment,
  assertFails,
  assertSucceeds,
} from "@firebase/rules-unit-testing";
import {
  doc,
  getDoc,
  getDocs,
  setDoc,
  updateDoc,
  deleteDoc,
  collection,
  serverTimestamp,
} from "firebase/firestore";

const PROJECT_ID = "burgonomics-test-rules";

// Default matches firebase.json; override only when 8080 is occupied locally
// (e.g. a proxy daemon owns it) by running the emulator on another port and
// pointing this at it. CI leaves it unset and keeps the canonical port.
const EMULATOR_PORT = Number(process.env.FIRESTORE_EMULATOR_PORT ?? 8080);

describe("Firestore Security Rules — CRM Hierarchy & RBAC", () => {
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
        `Firestore Emulator is not running on 127.0.0.1:${EMULATOR_PORT}. Skipping rules integration tests.`,
      );
      emulatorAvailable = false;
    }
  });

  afterAll(async () => {
    if (testEnv) {
      await testEnv.cleanup();
    }
  });

  beforeEach(async (context) => {
    if (!emulatorAvailable || !testEnv) {
      // Silent skips let RBAC rules rot green forever (Loop 9): in CI the
      // emulator job must run — fail hard instead of skipping.
      if (process.env.CI === "true") {
        throw new Error(
          "Firestore emulator unavailable in CI — the rules job must start it (see .github/workflows/ci.yml `rules` job).",
        );
      }
      context.skip();
      return;
    }

    await testEnv.clearFirestore();

    // Seed administrative users & baseline data using withSecurityRulesDisabled
    await testEnv.withSecurityRulesDisabled(async (context) => {
      const db = context.firestore();

      // Brand Owner Admin Doc
      await setDoc(doc(db, "admins", "brand_owner_1"), {
        email: "brand@burgonomics.com",
        role: "brand_owner",
        name: "Yash Brand Owner",
      });

      // Branch Owner 1 (Branch 01) Admin Doc
      await setDoc(doc(db, "admins", "branch_owner_1"), {
        email: "branch1@burgonomics.com",
        role: "branch_owner",
        branchId: "branch_01",
        name: "Navrangpura Operator",
      });

      // Branch Owner 2 (Branch 02) Admin Doc
      await setDoc(doc(db, "admins", "branch_owner_2"), {
        email: "branch2@burgonomics.com",
        role: "branch_owner",
        branchId: "branch_02",
        name: "Nehrunagar Operator",
      });

      // sec/rules-demotion-authority: the `admins/{uid}` registry is the SOLE
      // role authority - a token claim alone grants nothing. Staff fixtures
      // that assert ALLOWs therefore need a registry doc, not just a claim.
      await setDoc(doc(db, "admins", "support_1"), {
        email: "support@burgonomics.com",
        role: "support",
        name: "Support Operator",
      });
      await setDoc(doc(db, "admins", "regional_1"), {
        email: "regional@burgonomics.com",
        role: "regional_manager",
        name: "Regional Operator",
      });

      // Existing Customer
      await setDoc(doc(db, "customers", "cust_100"), {
        customerId: "cust_100",
        fullName: "Rahul Patel",
        phone: "+919876543210",
        loyaltyPoints: 250,
      });

      // Existing user profile (self-profile owner path for R17 trust-field tests)
      await setDoc(doc(db, "users", "cust_100"), {
        id: "cust_100",
        phone: "+919876543210",
        fullName: "Rahul Patel",
      });

      // F06: staff authorization is fail-closed on `users/{uid}.active`, so
      // every operator UID this suite signs in as needs an ACTIVE profile.
      for (const [uid, role] of [
        ["brand_owner_1", "brand_owner"],
        ["developer_1", "developer"],
        ["branch_owner_1", "branch_owner"],
        ["branch_owner_2", "branch_owner"],
        ["branch_staff_1", "branch_staff"],
        ["support_1", "support"],
        ["regional_1", "regional_manager"],
      ] as const) {
        await setDoc(doc(db, "users", uid), { role, active: true });
      }

      // Existing Branch 01
      await setDoc(doc(db, "branches", "branch_01"), {
        name: "Burgonomics Navrangpura",
        city: "Ahmedabad",
        status: "active",
      });

      // Existing Order at Branch 01
      await setDoc(doc(db, "orders", "order_501"), {
        orderId: "order_501",
        customerId: "cust_100",
        branchId: "branch_01",
        status: { kind: "in_progress", code: "PREPARING" },
        totals: { grandTotal: 349 },
        placedAt: new Date().toISOString(),
      });

      // Existing App Settings
      await setDoc(doc(db, "app_settings", "pricing"), {
        gstRate: 0.05,
        packingCharge: 20,
      });

      // SEC (anonymous public-reads audit): the legacy Petpooja mirrors are no
      // longer world-readable. Seed one doc per collection so the read-authority
      // pins below test a real document, not an empty collection (an empty
      // query would pass vacuously).
      for (const [collectionName, docId] of [
        ["petpooja_categories", "cat_rules_01"],
        ["petpooja_products", "prod_rules_01"],
        ["petpooja_offers", "offer_rules_01"],
      ] as const) {
        await setDoc(doc(db, collectionName, docId), { name: "Rules fixture" });
      }

      // 1:1 chat thread with stamped participants (writers must set these —
      // message reads are participant-gated, not admin-wide)
      await setDoc(doc(db, "chats", "branch_01_brand_owner_1"), {
        participantIds: ["branch_owner_1", "brand_owner_1"],
        branchId: "branch_01",
      });

      // Branch support ticket (Loop: pins the staff update field mask —
      // workflow fields allowed, money-action fields server-only)
      await setDoc(doc(db, "support_tickets", "tkt_rules_01"), {
        ticketNumber: "TICK-RULES-01",
        customerId: "cust_100",
        branchId: "branch_01",
        status: "open",
        subject: "Rules pin ticket",
      });

      // Loop 12: OTP-bypass pins — delivery vs takeaway handover paths
      await setDoc(doc(db, "orders", "ord_deliver_01"), {
        orderId: "ord_deliver_01",
        customerId: "cust_100",
        branchId: "branch_01",
        orderType: "delivery",
        status: { kind: "in_progress", code: "OUT_FOR_DELIVERY" },
        placedAt: new Date().toISOString(),
      });
      await setDoc(doc(db, "orders", "ord_takeaway_01"), {
        orderId: "ord_takeaway_01",
        customerId: "cust_100",
        branchId: "branch_01",
        orderType: "takeaway",
        status: { kind: "in_progress", code: "READY_FOR_PICKUP" },
        placedAt: new Date().toISOString(),
      });
      // Petpooja webhook log probe (Loop 1/120: rule block was top-level dead
      // code outside the documents match — admin reads default-denied)
      await setDoc(doc(db, "petpooja_webhook_logs", "wh_rules_01"), {
        storeId: "branch_01",
        type: "order",
        status: "success",
        timestamp: new Date().toISOString(),
      });
    });
  });

  // =========================================================================
  // 1. Anonymous Access Tests (5 cases)
  // =========================================================================

  it("1. [ANON-DENY] Anonymous request to read orders is DENIED", async () => {
    const unauthedDb = testEnv.unauthenticatedContext().firestore();
    await assertFails(getDoc(doc(unauthedDb, "orders", "order_501")));
  });

  it("2. [ANON-DENY] Anonymous request to read customer profile is DENIED", async () => {
    const unauthedDb = testEnv.unauthenticatedContext().firestore();
    await assertFails(getDoc(doc(unauthedDb, "customers", "cust_100")));
  });

  it("3. [ANON-DENY] Anonymous request to read admin profile is DENIED", async () => {
    const unauthedDb = testEnv.unauthenticatedContext().firestore();
    await assertFails(getDoc(doc(unauthedDb, "admins", "brand_owner_1")));
  });

  it("4. [ANON-DENY] Anonymous request to write payment audit is DENIED", async () => {
    const unauthedDb = testEnv.unauthenticatedContext().firestore();
    await assertFails(
      setDoc(doc(unauthedDb, "paymentAudits", "audit_999"), {
        orderId: "order_501",
        branchId: "branch_01",
        discrepancy: 50,
      }),
    );
  });

  it("5. [BRANCHES-ANON-DENY] Anonymous request to read branches is DENIED (hardened: was public)", async () => {
    const unauthedDb = testEnv.unauthenticatedContext().firestore();
    await assertFails(getDoc(doc(unauthedDb, "branches", "branch_01")));
  });

  it("5b. [BRANCHES-CUSTOMER-DENY] A signed-in customer cannot read branches (SEC-06: restIDs/payout account)", async () => {
    const custDb = testEnv.authenticatedContext("cust_100").firestore();
    await assertFails(getDoc(doc(custDb, "branches", "branch_01")));
  });

  it("5c. [BRANCHES-STAFF-ALLOW] Branch staff can read branches", async () => {
    const b1Db = testEnv.authenticatedContext("branch_owner_1").firestore();
    await assertSucceeds(getDoc(doc(b1Db, "branches", "branch_01")));
  });

  it("5d. [BRANCHES-SUPPORT-ALLOW] Support can read branches", async () => {
    const supportDb = testEnv.authenticatedContext("support_1", { role: "support" }).firestore();
    await assertSucceeds(getDoc(doc(supportDb, "branches", "branch_01")));
  });

  it("5e. [BRANCHES-REGIONAL-ALLOW] regional_manager can read branches", async () => {
    const regionalDb = testEnv
      .authenticatedContext("regional_1", { role: "regional_manager" })
      .firestore();
    await assertSucceeds(getDoc(doc(regionalDb, "branches", "branch_01")));
  });

  it("5f. [BRANCHES-ANON-DENY] An unauthenticated user cannot read branches", async () => {
    const anonDb = testEnv.unauthenticatedContext().firestore();
    await assertFails(getDoc(doc(anonDb, "branches", "branch_01")));
  });

  // =========================================================================
  // 2. Customer Scoping & Loyalty Global Tests (5 cases)
  // =========================================================================

  it("6. [CUSTOMER-READ-OWN] Customer can read their own order", async () => {
    const custDb = testEnv.authenticatedContext("cust_100").firestore();
    await assertSucceeds(getDoc(doc(custDb, "orders", "order_501")));
  });

  it("7. [CUSTOMER-CROSS-READ-DENY] Customer cannot read another customer's order", async () => {
    const intruderDb = testEnv.authenticatedContext("cust_999").firestore();
    await assertFails(getDoc(doc(intruderDb, "orders", "order_501")));
  });

  it("8. [CUSTOMER-LOYALTY-READ] Customer can read their own global loyalty points", async () => {
    const custDb = testEnv.authenticatedContext("cust_100").firestore();
    const snap = await getDoc(doc(custDb, "customers", "cust_100"));
    expect(snap.exists()).toBe(true);
    expect(snap.data()?.loyaltyPoints).toBe(250);
  });

  it("9. [CUSTOMER-LOYALTY-MUTATION-DENY] Customer cannot directly modify loyalty points", async () => {
    const custDb = testEnv.authenticatedContext("cust_100").firestore();
    await assertFails(
      updateDoc(doc(custDb, "customers", "cust_100"), {
        loyaltyPoints: 99999,
      }),
    );
  });

  it("10. [CUSTOMER-CREATE-ORDER-DENY] Customer cannot create even an owned pending order; server routes own order birth", async () => {
    const custDb = testEnv.authenticatedContext("cust_100").firestore();
    await assertFails(
      setDoc(doc(custDb, "orders", "order_new_1"), {
        orderId: "order_new_1",
        customerId: "cust_100",
        userId: "cust_100",
        branchId: "branch_01",
        paymentStatus: "Pending",
        status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
        totals: { grandTotal: 499 },
      }),
    );
  });

  // =========================================================================
  // 3. Branch Scoping & ownsBranch Tests (4 cases)
  // =========================================================================

  it("11. [BRANCH-OWNS-READ] Branch Owner of branch_01 can read orders at branch_01", async () => {
    const branch1Db = testEnv.authenticatedContext("branch_owner_1").firestore();
    await assertSucceeds(getDoc(doc(branch1Db, "orders", "order_501")));
  });

  it("12. [BRANCH-CROSS-READ-DENY] Branch Owner of branch_02 CANNOT read orders at branch_01", async () => {
    const branch2Db = testEnv.authenticatedContext("branch_owner_2").firestore();
    await assertFails(getDoc(doc(branch2Db, "orders", "order_501")));
  });

  it("13. [BRANCH-STATUS-UPDATE-DENY] Branch Owner of branch_01 cannot update order status directly (SEC-04: status only via POST /orders/bumpStatus)", async () => {
    const branch1Db = testEnv.authenticatedContext("branch_owner_1").firestore();
    await assertFails(
      updateDoc(doc(branch1Db, "orders", "order_501"), {
        status: { kind: "in_progress", code: "READY_FOR_PICKUP" },
      }),
    );
  });

  it("13b. [BRANCH-NON-STATUS-UPDATE-ALLOW] Branch Owner can still update non-status order fields at branch_01", async () => {
    const branch1Db = testEnv.authenticatedContext("branch_owner_1").firestore();
    await assertSucceeds(
      updateDoc(doc(branch1Db, "orders", "order_501"), {
        notes: "Extra napkins please",
      }),
    );
  });

  it("13c. [BRANCH-DEMOTED-DENY] a demoted operator whose ID token still carries the old role is DENIED immediately", async () => {
    // sec/rules-demotion-authority: the `admins/{uid}` registry is the SOLE
    // role authority. The demoted actor below still presents a live ID token
    // with `role: branch_owner` (valid for up to ~1h after demotion), but
    // their registry doc is gone - the exact write 13b allows must fail.
    await testEnv.withSecurityRulesDisabled(async (context) => {
      const db = context.firestore();
      await setDoc(doc(db, "admins", "demoted_owner_1"), {
        email: "demoted@burgonomics.com",
        role: "branch_owner",
        branchId: "branch_01",
        name: "Demoted Operator",
      });
      await setDoc(doc(db, "users", "demoted_owner_1"), {
        role: "branch_owner",
        active: true,
      });
    });
    // Sanity: with the registry doc present, the 13b write is allowed.
    const beforeDb = testEnv
      .authenticatedContext("demoted_owner_1", { role: "branch_owner" })
      .firestore();
    await assertSucceeds(
      updateDoc(doc(beforeDb, "orders", "order_501"), {
        notes: "Pre-demotion note",
      }),
    );
    // Demotion lands: registry doc deleted (what setUserCustomClaims does on
    // revoke), users profile stays active - the suspension lane is separate.
    await testEnv.withSecurityRulesDisabled(async (context) => {
      const db = context.firestore();
      await deleteDoc(doc(db, "admins", "demoted_owner_1"));
    });
    // Same live token, same write: now DENIED.
    const demotedDb = testEnv
      .authenticatedContext("demoted_owner_1", { role: "branch_owner" })
      .firestore();
    await assertFails(
      updateDoc(doc(demotedDb, "orders", "order_501"), {
        notes: "Post-demotion note",
      }),
      "A demoted operator must lose branch writes the moment the registry doc is gone",
    );
    // And the branch read goes with it (ownsBranch is unreachable without a role).
    await assertFails(getDoc(doc(demotedDb, "orders", "order_501")));
  });

  it("13d. [BRANCH-SCOPE-REGISTRY-ONLY] stale token branchIds neither grants nor revokes branch scope", async () => {
    // ownsBranch scope comes solely from admins/{uid} (branchIds list, or
    // the legacy singular branchId on that row). branch_owner_2's registry
    // row scopes branch_02 only, so a live token still listing branch_01
    // must NOT unlock the branch_01 order...
    const staleGrantDb = testEnv
      .authenticatedContext("branch_owner_2", { role: "branch_owner", branchIds: ["branch_01"] })
      .firestore();
    await assertFails(getDoc(doc(staleGrantDb, "orders", "order_501")));
    // ...and branch_owner_1 reads branch_01 via the registry even though
    // its token lists only branch_02.
    const registryScopeDb = testEnv
      .authenticatedContext("branch_owner_1", { role: "branch_owner", branchIds: ["branch_02"] })
      .firestore();
    await assertSucceeds(getDoc(doc(registryScopeDb, "orders", "order_501")));
  });

  it("14. [BRANCH-MUTATE-TOTALS-DENY] Branch Owner cannot tamper with order totals or pricing", async () => {
    const branch1Db = testEnv.authenticatedContext("branch_owner_1").firestore();
    await assertFails(
      updateDoc(doc(branch1Db, "orders", "order_501"), {
        totals: { grandTotal: 9999 },
      }),
    );
  });

  // =========================================================================
  // 4. Upcoming Branches & Brand Owner Privileges (2 cases)
  // =========================================================================

  // Review-5 finding 5: a branch is BORN in a launch lifecycle; the customer
  // gate may only be opened by POST /stores/setOperatingStatus (Admin SDK).
  it("15. [BRANCH-CREATE-GATE] Brand Owner cannot birth an already-active branch; launch states still allowed", async () => {
    const brandDb = testEnv.authenticatedContext("brand_owner_1").firestore();
    for (const [id, planted] of [
      ["branch_gate_active", { active: true }],
      ["branch_gate_status", { status: "active" }],
      ["branch_gate_both", { active: true, status: "active" }],
      ["branch_upcoming_03", { status: "upcoming", expectedOpenDate: "2026-11-01" }],
    ] as const) {
      await assertFails(
        setDoc(doc(brandDb, "branches", id), {
          name: "Burgonomics South Bopal",
          city: "Ahmedabad",
          ...planted,
        }),
      );
    }
    for (const [id, lifecycle] of [
      ["branch_launch_plain", {}],
      ["branch_launch_false", { active: false }],
      ["branch_launch_soon", { status: "coming_soon" }],
      ["branch_launch_paused", { status: "paused" }],
      ["branch_launch_false_soon", { active: false, status: "coming_soon" }],
    ] as const) {
      await assertSucceeds(
        setDoc(doc(brandDb, "branches", id), {
          name: "Burgonomics South Bopal",
          city: "Ahmedabad",
          ...lifecycle,
        }),
      );
    }
  });

  it("16. [BRANCH-CREATE-UPCOMING-DENY] Branch Owner CANNOT create upcoming branches (Q10)", async () => {
    const branch1Db = testEnv.authenticatedContext("branch_owner_1").firestore();
    await assertFails(
      setDoc(doc(branch1Db, "branches", "branch_upcoming_04"), {
        name: "Burgonomics Rogue Store",
        city: "Ahmedabad",
        status: "upcoming",
      }),
    );
  });

  // =========================================================================
  // 5. 1:1 Direct Chat Scoping & Payment Audit Immutability (2 cases)
  // =========================================================================

  it("17. [CHAT-PAIR-ALLOW] Branch Owner 1 and Brand Owner CAN message in their pair", async () => {
    const pairId = "branch_01_brand_owner_1";
    // The message body is now identity-pinned (audit F3): senderId must be the
    // caller, readBy may only contain the caller, and the shape is key-masked to
    // what chatService.sendMessage actually writes. This fixture therefore
    // carries the real payload instead of a two-key minimal doc that no client
    // ever produced — a two-key doc would let a message be written with no
    // author identity at all.
    const branch1Db = testEnv
      .authenticatedContext("branch_owner_1", { role: "branch_owner" })
      .firestore();
    await assertSucceeds(
      setDoc(doc(branch1Db, "chats", pairId, "messages", "msg_001"), {
        chatId: pairId,
        senderId: "branch_owner_1",
        // chatSenderNameIsOwn pins a claimed name to the caller's stored
        // admins/{uid} name ("Navrangpura Operator" for this fixture).
        senderName: "Navrangpura Operator",
        senderRole: "branch_owner",
        text: "Stock delivered for today",
        imageUrl: null,
        orderReference: null,
        ticketReference: null,
        createdAt: new Date(),
        readBy: ["branch_owner_1"],
      }),
    );

    const brandDb = testEnv.authenticatedContext("brand_owner_1").firestore();
    await assertSucceeds(getDoc(doc(brandDb, "chats", pairId, "messages", "msg_001")));

    // Participant staffer reads its own thread even without brand role.
    const branch1ReaderDb = testEnv.authenticatedContext("branch_owner_1").firestore();
    await assertSucceeds(getDoc(doc(branch1ReaderDb, "chats", pairId, "messages", "msg_001")));
  });

  it("18. [CHAT-CROSS-DENY] Branch Owner 2 CANNOT access messages for Branch 1 pair", async () => {
    const pairId = "branch_01_brand_owner_1";
    const branch2Db = testEnv.authenticatedContext("branch_owner_2").firestore();
    await assertFails(getDoc(doc(branch2Db, "chats", pairId, "messages", "msg_001")));
  });

  it("19. [TICKET-STAFF-MASK-ALLOW] Branch staff CAN advance status and the SLA timestamps", async () => {
    const branch1Db = testEnv.authenticatedContext("branch_owner_1").firestore();
    // `timeline` is server-only (sec/rules-status-timeline) and is covered by
    // test 19b below. `resolution` and `assignedTo` are server-only outcomes
    // (POST /tickets/resolve and /tickets/escalate) and are covered by 19a.
    // The remaining client mask is status (non-terminal) plus lastActivityAt/
    // updatedAt, both pinned to the server request time.
    await assertSucceeds(
      updateDoc(doc(branch1Db, "support_tickets", "tkt_rules_01"), {
        status: "in_progress",
        lastActivityAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      }),
    );
  });

  it("19a. [TICKET-STAFF-OUTCOME-DENY] Branch staff CANNOT plant resolution or escalate assignedTo", async () => {
    const branch1Db = testEnv.authenticatedContext("branch_owner_1").firestore();
    // Outcomes are server-owned: the /tickets/resolve and /tickets/escalate
    // routes enforce staff role, branch scope, audit trail and the tier rank
    // check. A client mask over these fields would let a branch client plant an
    // official-looking resolution or self-escalate to developer_team.
    await assertFails(
      updateDoc(doc(branch1Db, "support_tickets", "tkt_rules_01"), {
        resolution: "Looking into it",
      }),
    );
    await assertFails(
      updateDoc(doc(branch1Db, "support_tickets", "tkt_rules_01"), {
        "assignedTo.tier": "branch",
      }),
    );
    await assertFails(
      updateDoc(doc(branch1Db, "support_tickets", "tkt_rules_01"), {
        status: "in_progress",
        resolution: "Looking into it",
      }),
    );
  });

  it("19b. [TICKET-TIMELINE-DENY] Branch staff CANNOT write the ticket timeline", async () => {
    const branch1Db = testEnv.authenticatedContext("branch_owner_1").firestore();
    // The old guard was `after.hasAll(before)`: set membership, so an append, a
    // reorder or a backdated prepend all passed. The /tickets/* routes write it
    // through the Admin SDK, so the client mask no longer contains it.
    await assertFails(
      updateDoc(doc(branch1Db, "support_tickets", "tkt_rules_01"), {
        timeline: [{ action: "message_added" }],
      }),
    );
  });

  it("20. [TICKET-MONEY-DENY] Branch staff CANNOT write money-action fields directly", async () => {
    const branch1Db = testEnv.authenticatedContext("branch_owner_1").firestore();
    await assertFails(
      updateDoc(doc(branch1Db, "support_tickets", "tkt_rules_01"), {
        status: "resolved",
        refundAmount: 99,
      }),
    );
  });

  it("20b. [ORDER-REFUND-LEDGER-DENY] Branch staff CANNOT plant refund ledger/accounting fields", async () => {
    const branch1Db = testEnv.authenticatedContext("branch_owner_1").firestore();
    await assertFails(
      updateDoc(doc(branch1Db, "orders", "order_501"), {
        refundLedger: { fake_refund: 5000 },
        refundedTotalPaise: 5000,
        refundOverCapturedPaise: 5000,
        refundNeedsReview: false,
      }),
    );
  });

  it("20c. [ORDER-REFUND-LEDGER-BRAND-DENY] Brand Owner CANNOT plant refund ledger/accounting fields", async () => {
    const brandDb = testEnv.authenticatedContext("brand_owner_1").firestore();
    await assertFails(
      updateDoc(doc(brandDb, "orders", "order_501"), {
        refundLedger: { fake_refund: 5000 },
        refundedTotalPaise: 5000,
      }),
    );
  });

  it("21. [WEBHOOKLOG-ADMIN-ALLOW] Brand Owner CAN read petpooja webhook logs", async () => {
    const brandDb = testEnv.authenticatedContext("brand_owner_1").firestore();
    await assertSucceeds(getDoc(doc(brandDb, "petpooja_webhook_logs", "wh_rules_01")));
  });

  it("22. [WEBHOOKLOG-ANON-DENY] Anonymous request to read petpooja webhook logs is DENIED", async () => {
    const anonDb = testEnv.unauthenticatedContext().firestore();
    await assertFails(getDoc(doc(anonDb, "petpooja_webhook_logs", "wh_rules_01")));
  });

  it("23. [OTP-BYPASS-DENY] Branch staff CANNOT flip a delivery order straight to DELIVERED", async () => {
    const branch1Db = testEnv.authenticatedContext("branch_owner_1").firestore();
    await assertFails(
      updateDoc(doc(branch1Db, "orders", "ord_deliver_01"), {
        status: { kind: "completed", code: "DELIVERED" },
      }),
    );
  });

  it("24. [TAKEAWAY-DELIVER-DENY] Branch staff cannot complete a takeaway order by direct status write (completion is server-owned: partnerFunctionsApi.bumpOrderStatus -> functions orderStatus.ts terminal PICKED_UP)", async () => {
    const branch1Db = testEnv.authenticatedContext("branch_owner_1").firestore();
    await assertFails(
      updateDoc(doc(branch1Db, "orders", "ord_takeaway_01"), {
        status: { kind: "completed", code: "DELIVERED" },
      }),
    );
  });

  it("25. [BROADCAST-ADMIN-ALLOW] Brand Owner CAN read broadcast history", async () => {
    const brandDb = testEnv.authenticatedContext("brand_owner_1").firestore();
    await assertSucceeds(getDoc(doc(brandDb, "broadcasts", "bc_rules_01")));
  });

  it("26. [BROADCAST-WRITE-DENY] Branch staff CANNOT write broadcast history directly", async () => {
    const branch1Db = testEnv.authenticatedContext("branch_owner_1").firestore();
    await assertFails(
      setDoc(doc(branch1Db, "broadcasts", "bc_rules_evil"), {
        title: "Fake",
        successCount: 99999,
      }),
    );
  });

  it("27. [CUSTOMER-WHATSAPP-OPTIN-ALLOW] Customer can toggle their own whatsappOptIn preference", async () => {
    const custDb = testEnv.authenticatedContext("cust_100").firestore();
    await assertSucceeds(
      updateDoc(doc(custDb, "orders", "order_501"), {
        whatsappOptIn: false,
        updatedAt: new Date().toISOString(),
      }),
    );
  });

  it("28. [CUSTOMER-ORDER-FIELD-DENY] Customer cannot write money fields on their own order", async () => {
    const custDb = testEnv.authenticatedContext("cust_100").firestore();
    await assertFails(
      updateDoc(doc(custDb, "orders", "order_501"), {
        totals: { grandTotal: 1 },
        whatsappOptIn: false,
      }),
    );
  });

  // =========================================================================
  // 6. ORDERS CREATE HARDENING (audit: identity-only create was
  //    client-priced / privileged-key plantable)
  // =========================================================================

  it("29. [ORDERS-CREATE-VICTIM-ID-DENY] Customer cannot birth an order stamped to a victim in BOTH identity fields", async () => {
    const attackerDb = testEnv.authenticatedContext("attacker_1").firestore();
    await assertFails(
      setDoc(doc(attackerDb, "orders", "ord_evil_1"), {
        customerId: "victim_999",
        userId: "victim_999",
        branchId: "branch_01",
        status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
        totals: { grandTotal: 1 },
      }),
    );
  });

  it("30. [ORDERS-CREATE-SPLIT-IDENTITY-DENY] Customer cannot pair own customerId with a victim userId (old `||` lanes both closed)", async () => {
    const custDb = testEnv.authenticatedContext("cust_100").firestore();
    await assertFails(
      setDoc(doc(custDb, "orders", "ord_evil_2"), {
        customerId: "cust_100",
        userId: "victim_999",
        branchId: "branch_01",
        status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
      }),
    );
  });

  it("31. [ORDERS-CREATE-PRIVILEGED-KEYS-DENY] Customer create cannot carry server-owned keys at birth (OTP/refund/pricing/dispatch)", async () => {
    const custDb = testEnv.authenticatedContext("cust_100").firestore();
    await assertFails(
      setDoc(doc(custDb, "orders", "ord_evil_3"), {
        customerId: "cust_100",
        userId: "cust_100",
        branchId: "branch_01",
        status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
        deliveryOtp: "123456",
        deliveryOtpHash: "deadbeef",
        refundStatus: "approved",
        pricing: { grandTotal: 1 },
        petpoojaOrderId: "PP-FAKE-1",
        dispatchStatus: "booked",
      }),
    );
  });

  it("32. [ORDERS-CREATE-PLANTED-STATUS-DENY] Customer create cannot be born DELIVERED/terminal", async () => {
    const custDb = testEnv.authenticatedContext("cust_100").firestore();
    await assertFails(
      setDoc(doc(custDb, "orders", "ord_evil_4"), {
        customerId: "cust_100",
        userId: "cust_100",
        branchId: "branch_01",
        status: { code: "DELIVERED", label: "Delivered", kind: "completed", terminal: true },
      }),
    );
  });

  it("33. [ORDERS-CREATE-PLANTED-PAID-DENY] Customer create cannot be born paid ('paid' or POS 'completed')", async () => {
    const custDb = testEnv.authenticatedContext("cust_100").firestore();
    const base = {
      customerId: "cust_100",
      userId: "cust_100",
      branchId: "branch_01",
      status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
    };
    await assertFails(
      setDoc(doc(custDb, "orders", "ord_evil_5a"), { ...base, paymentStatus: "paid" }),
    );
    await assertFails(
      setDoc(doc(custDb, "orders", "ord_evil_5b"), { ...base, paymentStatus: "completed" }),
    );
  });

  it("34. [ORDERS-CREATE-WALKIN-DENY] Branch staff cannot birth a POS walk-in order", async () => {
    const branch1Db = testEnv.authenticatedContext("branch_owner_1").firestore();
    // ORDER-SECURITY-CONTRACT-R1 §A: sentinel creation moves to POST /orders/createWalkIn.
    await assertFails(
      setDoc(doc(branch1Db, "orders", "ord_pos_01"), {
        customerId: "cust_walkin",
        userId: "branch_owner_1",
        customerName: "Walk-in Customer",
        branchId: "branch_01",
        status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
        paymentStatus: "completed",
        total: 349,
      }),
    );
  });

  it("35. [ORDERS-CREATE-WALKIN-NONSTAFF-DENY] A customer cannot use the walk-in lane", async () => {
    const custDb = testEnv.authenticatedContext("cust_100").firestore();
    await assertFails(
      setDoc(doc(custDb, "orders", "ord_pos_evil_1"), {
        customerId: "cust_walkin",
        userId: "cust_100",
        branchId: "branch_01",
        status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
        paymentStatus: "completed",
      }),
    );
  });

  it("36. [ORDERS-CREATE-WALKIN-CROSS-BRANCH-DENY] Branch staff cannot create walk-in orders stamped to someone else's branch", async () => {
    const branch2Db = testEnv.authenticatedContext("branch_owner_2").firestore();
    await assertFails(
      setDoc(doc(branch2Db, "orders", "ord_pos_evil_2"), {
        customerId: "cust_walkin",
        userId: "branch_owner_2",
        branchId: "branch_01",
        status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
        paymentStatus: "completed",
      }),
    );
  });

  it("37. [ORDERS-CREATE-WALKIN-PRIVILEGED-KEYS-DENY] Walk-in lane cannot plant delivery OTP at birth either", async () => {
    const branch1Db = testEnv.authenticatedContext("branch_owner_1").firestore();
    await assertFails(
      setDoc(doc(branch1Db, "orders", "ord_pos_evil_3"), {
        customerId: "cust_walkin",
        userId: "branch_owner_1",
        branchId: "branch_01",
        status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
        paymentStatus: "completed",
        deliveryOtp: "999999",
      }),
    );
  });

  // =========================================================================
  // 7. SHADOW SUBCOLLECTION, CUSTOMERS DENYLIST, CHATS MASK,
  //    PRODUCTS CREATE, TICKETS CREATE (audit hardening)
  // =========================================================================

  it("38. [USER-ORDERS-SUBCOLLECTION-DENY] users/{uid}/orders is server-only — owner cannot create shadow orders", async () => {
    const custDb = testEnv.authenticatedContext("cust_100").firestore();
    await assertFails(
      setDoc(doc(custDb, "users", "cust_100", "orders", "shadow_1"), {
        totals: { grandTotal: 99999 },
        status: { code: "DELIVERED", label: "Delivered", kind: "completed", terminal: true },
      }),
    );
  });

  it("39. [CUSTOMERS-CREATE-ALLOW] Customer can create their own clean profile doc", async () => {
    const newCustDb = testEnv.authenticatedContext("cust_new").firestore();
    await assertSucceeds(
      setDoc(doc(newCustDb, "customers", "cust_new"), {
        customerId: "cust_new",
        fullName: "New User",
      }),
    );
  });

  it("40. [CUSTOMERS-CREATE-ESCALATION-DENY] Customer cannot birth their profile with role/claim/PII escalation fields", async () => {
    const newCustDb = testEnv.authenticatedContext("cust_new").firestore();
    await assertFails(
      setDoc(doc(newCustDb, "customers", "cust_new"), {
        customerId: "cust_new",
        role: "brand_owner",
        isAdmin: true,
        loyaltyPoints: 99999,
      }),
    );
    const custDb = testEnv.authenticatedContext("cust_100").firestore();
    await assertFails(
      setDoc(doc(custDb, "customers", "cust_100"), {
        customerId: "cust_100",
        phone: "+919999999999",
        email: "spoof@evil.test",
        createdAt: new Date().toISOString(),
      }),
    );
  });

  it("41. [CUSTOMERS-UPDATE-ESCALATION-DENY] Customer update cannot write escalation/PII projection fields", async () => {
    const custDb = testEnv.authenticatedContext("cust_100").firestore();
    await assertFails(updateDoc(doc(custDb, "customers", "cust_100"), { phone: "+919999999999" }));
    await assertFails(updateDoc(doc(custDb, "customers", "cust_100"), { isAdmin: true }));
    await assertFails(
      updateDoc(doc(custDb, "customers", "cust_100"), { createdAt: new Date().toISOString() }),
    );
  });

  it("42. [CUSTOMERS-CLEAN-UPDATE-ALLOW] Customer can update their own non-privileged profile fields", async () => {
    const custDb = testEnv.authenticatedContext("cust_100").firestore();
    await assertSucceeds(updateDoc(doc(custDb, "customers", "cust_100"), { fullName: "Rahul P." }));
  });

  it("43. [CHATS-REPLY-ALLOW] Participant can update reply metadata on their thread", async () => {
    const branch1Db = testEnv.authenticatedContext("branch_owner_1").firestore();
    // Preview timestamps must be real timestamps bounded by request.time + 5m
    // (chatPreviewTimestampsAreBounded); an ISO string is no longer a preview
    // stamp. The sender is the caller's own stored admins name.
    await assertSucceeds(
      updateDoc(doc(branch1Db, "chats", "branch_01_brand_owner_1"), {
        lastMessageText: "Acknowledged",
        lastMessageSender: "Navrangpura Operator",
        lastMessageAt: new Date(),
        updatedAt: new Date(),
      }),
    );
  });

  it("44. [CHATS-PARTICIPANT-REWRITE-DENY] Participant cannot rewrite thread membership (participantIds/participantNames)", async () => {
    const branch1Db = testEnv.authenticatedContext("branch_owner_1").firestore();
    await assertFails(
      updateDoc(doc(branch1Db, "chats", "branch_01_brand_owner_1"), {
        participantIds: ["branch_owner_1", "brand_owner_1", "victim_999"],
      }),
    );
    await assertFails(
      updateDoc(doc(branch1Db, "chats", "branch_01_brand_owner_1"), {
        participantNames: { branch_owner_1: "Hijacked" },
      }),
    );
  });

  it("44b. [CHATS-DM-CREATE-CLAMP] DM create requires exactly 2 participants incl. creator and deterministic dm_<a>_<b> id (either order)", async () => {
    const creatorDb = testEnv.authenticatedContext("dm_creator_1").firestore();
    // Legit: sorted order and reversed order both admitted.
    await assertSucceeds(
      setDoc(doc(creatorDb, "chats", "dm_dm_creator_1_dm_peer_1"), {
        type: "direct_dm",
        participantIds: ["dm_creator_1", "dm_peer_1"],
      }),
    );
    await assertSucceeds(
      setDoc(doc(creatorDb, "chats", "dm_dm_peer_2_dm_creator_1"), {
        type: "direct_dm",
        participantIds: ["dm_creator_1", "dm_peer_2"],
      }),
    );
    // Attacker-authored membership: 3 participants, creator absent, or an
    // id that does not match the participant pair are all denied — and the
    // brand arm (channel-scoped) cannot bypass the clamp for a DM-shaped room.
    await assertFails(
      setDoc(doc(creatorDb, "chats", "dm_dm_creator_1_victim_999"), {
        type: "direct_dm",
        participantIds: ["dm_creator_1", "dm_peer_1", "victim_999"],
      }),
    );
    await assertFails(
      setDoc(doc(creatorDb, "chats", "dm_victim_a_victim_b"), {
        type: "direct_dm",
        participantIds: ["victim_a", "victim_b"],
      }),
    );
    await assertFails(
      setDoc(doc(creatorDb, "chats", "dm_dm_creator_1_someone_else"), {
        type: "direct_dm",
        participantIds: ["dm_creator_1", "dm_peer_1"],
      }),
    );
    await assertFails(
      setDoc(doc(creatorDb, "chats", "arbitrary_room_1"), {
        type: "direct_dm",
        participantIds: ["dm_creator_1", "dm_peer_1"],
      }),
    );
    const brandDb = testEnv.authenticatedContext("brand_owner_1").firestore();
    await assertFails(
      setDoc(doc(brandDb, "chats", "dm_brand_owner_1_victim_999"), {
        type: "direct_dm",
        participantIds: ["brand_owner_1", "dm_peer_1", "victim_999"],
      }),
    );
  });

  it("44c. [CHATS-CREATE-IDENTITY-ALLOW] DM create with a well-formed identity payload is admitted", async () => {
    const creatorDb = testEnv.authenticatedContext("dm_creator_1").firestore();
    // dm_creator_1 has no stored profile, so its own name is the exact
    // customer fallback. 'System' is a channel-seed stamp only; a DM preview
    // claiming it is refused (44d).
    await assertSucceeds(
      setDoc(doc(creatorDb, "chats", "dm_dm_creator_1_dm_peer_9"), {
        type: "direct_dm",
        title: "Customer & Peer",
        participantIds: ["dm_creator_1", "dm_peer_9"],
        participantNames: { dm_creator_1: "Customer", dm_peer_9: "Peer" },
        lastMessageText: "",
        lastMessageSender: "Customer",
        lastMessageAt: new Date(),
        updatedAt: new Date(),
      }),
    );
    await assertSucceeds(
      setDoc(doc(creatorDb, "chats", "dm_dm_creator_1_dm_peer_8"), {
        type: "direct_dm",
        title: "Customer & Peer",
        participantIds: ["dm_creator_1", "dm_peer_8"],
        participantNames: { dm_creator_1: "Customer", dm_peer_8: "Peer" },
        lastMessageText: "hi",
        lastMessageSender: "Customer",
        lastMessageAt: new Date(),
        updatedAt: new Date(),
      }),
    );
  });

  it("44d. [CHATS-CREATE-IDENTITY-DENY] a participant cannot forge an official room or impersonate staff at create", async () => {
    const creatorDb = testEnv.authenticatedContext("dm_creator_1").firestore();
    // The base payload carries the caller's own fallback name so every denial
    // below is attributable to the single field its case overrides.
    const docFor = (peer: string, extra: Record<string, unknown>) =>
      setDoc(doc(creatorDb, "chats", `dm_dm_creator_1_${peer}`), {
        type: "direct_dm",
        title: "Customer & Peer",
        participantIds: ["dm_creator_1", peer],
        participantNames: { dm_creator_1: "Customer", [peer]: "Peer" },
        lastMessageText: "",
        lastMessageSender: "Customer",
        lastMessageAt: new Date(),
        updatedAt: new Date(),
        ...extra,
      });
    // 'System' is a channel-create seed only; a DM preview claiming it would
    // inject a spoofed room into the peer's inbox.
    await assertFails(docFor("dm_peer_sys", { lastMessageSender: "System" }));
    // Sender impersonation: only the caller's own name.
    await assertFails(docFor("dm_peer_7", { lastMessageSender: "Burgonomics Support" }));
    // Official-looking room: brand-support title, and a channel type on a DM.
    await assertFails(docFor("dm_peer_6", { title: "Burgonomics Support" }));
    await assertFails(docFor("dm_peer_5", { type: "branch_channel" }));
    // participantNames: caller entry forged, peer entry forged, extra key.
    await assertFails(
      docFor("dm_peer_4", {
        participantNames: { dm_creator_1: "Burgonomics Support", dm_peer_4: "Peer" },
      }),
    );
    await assertFails(
      docFor("dm_peer_3", {
        participantNames: { dm_creator_1: "Customer", dm_peer_3: "Burgonomics Support" },
      }),
    );
    await assertFails(
      docFor("dm_peer_2", {
        participantNames: { dm_creator_1: "Customer", dm_peer_2: "Peer", victim_999: "Victim" },
      }),
    );
    // Reply-metadata field types.
    await assertFails(docFor("dm_peer_1", { lastMessageText: 42 }));
    await assertFails(docFor("dm_peer_0", { lastMessageAt: 42 }));
  });

  it("44e. [CHATS-BRAND-UPDATE-MASK] the brand update arm carries the participant field mask", async () => {
    const brandDb = testEnv.authenticatedContext("brand_owner_1").firestore();
    const thread = doc(brandDb, "chats", "branch_01_brand_owner_1");
    await assertFails(updateDoc(thread, { participantIds: ["brand_owner_1", "victim_999"] }));
    await assertFails(updateDoc(thread, { title: "Hijacked" }));
    await assertFails(updateDoc(thread, { participantNames: { brand_owner_1: "Hijacked" } }));
    // Reply metadata with the brand owner's own stored name still passes.
    await assertSucceeds(
      updateDoc(thread, {
        lastMessageText: "Acknowledged",
        lastMessageSender: "Yash Brand Owner",
        lastMessageAt: new Date(),
        updatedAt: new Date(),
      }),
    );
  });

  it("45. [PRODUCTS-COMBO-CREATE-ALLOW] Branch staff can create a combo product with price (pins createComboMeal payload)", async () => {
    const branch1Db = testEnv.authenticatedContext("branch_owner_1").firestore();
    await assertSucceeds(
      setDoc(doc(branch1Db, "products", "combo_rules_01"), {
        id: "combo_rules_01",
        name: "Rules Combo",
        description: "Burger + Fries",
        price: 299,
        originalPrice: 349,
        categoryId: "cat_combos",
        categoryName: "Combo Meals",
        branchId: "branch_01",
        inStock: true,
        isCombo: true,
      }),
    );
  });

  it("46b. [PRODUCTS-COMBO-RESTID-DENY] Branch roles cannot choose the customer-menu scope", async () => {
    // restId decides which outlet's customer menu renders the product. A branch
    // role writing it could plant a combo in another outlet's menu. The server
    // trigger derives it from the writer's own branch secrets.
    const branch1Db = testEnv.authenticatedContext("branch_owner_1").firestore();
    await assertFails(
      setDoc(doc(branch1Db, "products", "combo_evil_scope"), {
        id: "combo_evil_scope",
        name: "Injected Combo",
        price: 1,
        categoryId: "cat_combos",
        categoryName: "Combo Meals",
        branchId: "branch_01",
        inStock: true,
        isCombo: true,
        restId: "victim_outlet_999",
      }),
    );
    // Brand catalog imports keep the field.
    const brandDb = testEnv.authenticatedContext("brand_owner_1").firestore();
    await assertSucceeds(
      setDoc(doc(brandDb, "products", "prod_brand_scope_ok"), {
        name: "Brand Combo",
        price: 199,
        categoryId: "cat_combos",
        categoryName: "Combo Meals",
        branchId: "branch_01",
        isCombo: true,
        restId: "5439",
      }),
    );
  });

  it("46. [PRODUCTS-CREATE-DENYLIST-DENY] Branch staff cannot plant costPrice / discount fields / fabricated petpoojaItemId at birth", async () => {
    const branch1Db = testEnv.authenticatedContext("branch_owner_1").firestore();
    const base = {
      name: "Shady Item",
      price: 1,
      branchId: "branch_01",
    };
    await assertFails(
      setDoc(doc(branch1Db, "products", "prod_evil_1"), { ...base, costPrice: 500 }),
    );
    await assertFails(
      setDoc(doc(branch1Db, "products", "prod_evil_2"), { ...base, discountPercentage: 99 }),
    );
    await assertFails(
      setDoc(doc(branch1Db, "products", "prod_evil_3"), { ...base, petpoojaItemId: "PP-BRG-101" }),
    );
  });

  it("47. [PRODUCTS-BRAND-CREATE-ALLOW] Brand owner catalog creates work without costPrice; costPrice lives in products_private", async () => {
    const brandDb = testEnv.authenticatedContext("brand_owner_1").firestore();
    const branch1Db = testEnv.authenticatedContext("branch_owner_1").firestore();
    await assertFails(
      setDoc(doc(brandDb, "products", "prod_brand_cost_denied"), {
        name: "Classic Burger",
        price: 129,
        costPrice: 60,
        branchId: "branch_01",
      }),
    );
    await assertSucceeds(
      setDoc(doc(brandDb, "products", "prod_brand_01"), {
        name: "Classic Burger",
        price: 129,
        branchId: "branch_01",
      }),
    );
    await assertSucceeds(
      setDoc(doc(brandDb, "products_private", "prod_brand_01"), {
        costPrice: 60,
      }),
    );
    await assertFails(getDoc(doc(branch1Db, "products_private", "prod_brand_01")));
  });

  // Review-5 finding 3: ticket creation is SERVER-ONLY on both collections.
  // POST /tickets/create and its Admin SDK write are the sole birth lane; the
  // disabled-rules context below stands in for that server write and proves
  // reads of the resulting ticket still work for staff.
  it("48. [TICKETS-CREATE-CLIENT-DENY] Authenticated user cannot create a clean ticket directly", async () => {
    const branch1Db = testEnv.authenticatedContext("branch_owner_1").firestore();
    for (const collectionName of ["support_tickets", "tickets"]) {
      await assertFails(
        setDoc(doc(branch1Db, collectionName, "tkt_new_01"), {
          ticketNumber: "TICK-NEW-01",
          customerId: "branch_owner_1",
          branchId: "branch_01",
          status: "open",
          subject: "Printer jam",
        }),
      );
    }
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), "support_tickets", "tkt_new_01"), {
        ticketNumber: "TICK-NEW-01",
        customerId: "branch_owner_1",
        branchId: "branch_01",
        status: "open",
        subject: "Printer jam",
      });
    });
    await assertSucceeds(getDoc(doc(branch1Db, "support_tickets", "tkt_new_01")));
  });

  // Review-5 finding 3: with `allow create: if false` even a payload without
  // these server-stamped fields is refused, so the older escalation probes
  // below remain denied for the same reason.
  it("49. [TICKETS-CREATE-PRIORITY-DENY] Client create cannot self-set priority or assignedTo (server-stamped via POST /tickets/create)", async () => {
    const branch1Db = testEnv.authenticatedContext("branch_owner_1").firestore();
    await assertFails(
      setDoc(doc(branch1Db, "support_tickets", "tkt_evil_01"), {
        customerId: "branch_owner_1",
        branchId: "branch_01",
        status: "open",
        subject: "Queue jump",
        priority: "urgent",
      }),
    );
    await assertFails(
      setDoc(doc(branch1Db, "tickets", "tkt_evil_02"), {
        customerId: "branch_owner_1",
        branchId: "branch_01",
        status: "open",
        subject: "Self-assign",
        assignedTo: { tier: "developer_team" },
      }),
    );
  });

  // =========================================================================
  // 8. TENANT / SERVER-OWNED FIELD MASKS (30 Oct hardening regressions)
  // =========================================================================

  it("50. [USERS-CREATE-TENANT-DENY] Customer cannot birth their user doc with tenant or lifecycle authority", async () => {
    const custDb = testEnv.authenticatedContext("cust_100").firestore();
    for (const planted of [
      { branchIds: ["branch_01"] },
      { cityIds: ["ahmedabad"] },
      { active: true },
      { isDeleted: false },
    ]) {
      await assertFails(setDoc(doc(custDb, "users", "cust_100"), { name: "Customer", ...planted }));
    }
  });

  it("51. [USERS-UPDATE-TENANT-DENY] Customer cannot grant themselves tenant scope or self-reactivate a deleted profile", async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), "users", "cust_100"), { name: "Customer" });
    });
    const custDb = testEnv.authenticatedContext("cust_100").firestore();
    for (const planted of [
      { branchIds: ["branch_01"] },
      { cityIds: ["ahmedabad"] },
      { active: true },
      { isDeleted: false },
      { deletedAt: null },
    ]) {
      await assertFails(updateDoc(doc(custDb, "users", "cust_100"), planted));
    }
  });

  it("52. [USERS-UPDATE-CLEAN-ALLOW] Customer can still update their own ordinary profile fields", async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), "users", "cust_100"), { name: "Customer" });
    });
    const custDb = testEnv.authenticatedContext("cust_100").firestore();
    await assertSucceeds(updateDoc(doc(custDb, "users", "cust_100"), { name: "Renamed Customer" }));
  });

  it("53. [BRAND-ORDER-REFUND-LEDGER-DENY] Brand owner cannot plant refund accounting the rules now reserve for the server", async () => {
    const brandDb = testEnv.authenticatedContext("brand_owner_1").firestore();
    for (const planted of [
      { refundLedger: { captured: 349 } },
      { refundedTotalPaise: 34900 },
      { refundOverCapturedPaise: 1000 },
      { refundNeedsReview: true },
    ]) {
      await assertFails(updateDoc(doc(brandDb, "orders", "order_501"), planted));
    }
  });

  it("54. [BRAND-OTP-UPDATE-DENY] Brand owner cannot rewrite delivery OTP proof fields on an update", async () => {
    const brandDb = testEnv.authenticatedContext("brand_owner_1").firestore();
    await assertFails(
      updateDoc(doc(brandDb, "orders", "ord_deliver_01"), { deliveryOtp: "000000" }),
    );
  });

  it("55. [BRAND-DIRECT-DELIVERED-DENY] Brand owner cannot flip a delivery order to DELIVERED without OTP proof", async () => {
    const brandDb = testEnv.authenticatedContext("brand_owner_1").firestore();
    await assertFails(
      updateDoc(doc(brandDb, "orders", "ord_deliver_01"), {
        status: { code: "DELIVERED", label: "Delivered", kind: "completed", terminal: true },
      }),
    );
  });

  // Review-5 finding 2: the admins/{uid} role registry is server-only. Brand
  // clients used to bypass setUserCustomClaims (role validation, audit row,
  // claims mirror, token revocation); role changes now travel through
  // POST /auth/assignRole et al. with the Admin SDK. Self/brand reads survive.
  it("56. [ADMIN-REGISTRY-CLIENT-WRITE-DENY] Brand/client admin registry writes are refused, reads preserved", async () => {
    const brandDb = testEnv.authenticatedContext("brand_owner_1").firestore();
    const branchDb = testEnv.authenticatedContext("branch_owner_1").firestore();
    await assertFails(setDoc(doc(brandDb, "admins", "planted_staff"), { role: "brand_owner" }));
    await assertFails(updateDoc(doc(brandDb, "admins", "branch_owner_1"), { role: "brand_owner" }));
    await assertFails(deleteDoc(doc(brandDb, "admins", "branch_owner_1")));
    await assertFails(setDoc(doc(branchDb, "admins", "planted_self"), { role: "branch_owner" }));
    await assertFails(updateDoc(doc(branchDb, "admins", "branch_owner_1"), { role: "support" }));
    await assertFails(deleteDoc(doc(branchDb, "admins", "branch_owner_1")));
    await assertSucceeds(getDoc(doc(branchDb, "admins", "branch_owner_1")));
    await assertSucceeds(getDoc(doc(brandDb, "admins", "branch_owner_1")));
    // Server lane (rules-disabled context) still owns the registry.
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), "admins", "server_seeded_staff"), {
        role: "support",
      });
    });
    await assertSucceeds(getDoc(doc(brandDb, "admins", "server_seeded_staff")));
  });

  // =========================================================================
  // R17: users/{uid} tenant/trust field protection
  // =========================================================================

  it("50. [USERS-CREATE-CLEAN-ALLOW] Self can create a clean user profile doc", async () => {
    const newCustDb = testEnv.authenticatedContext("cust_new").firestore();
    await assertSucceeds(
      setDoc(doc(newCustDb, "users", "cust_new"), {
        id: "cust_new",
        phone: "+919000000000",
        fullName: "New User",
        createdAt: new Date().toISOString(),
      }),
    );
  });

  it("51. [USERS-CREATE-PROTECTED-DENY] Self cannot birth protected tenant/trust fields", async () => {
    const newCustDb = testEnv.authenticatedContext("cust_new").firestore();
    await assertFails(
      setDoc(doc(newCustDb, "users", "cust_new"), {
        id: "cust_new",
        phone: "+919000000000",
        role: "brand_owner",
      }),
    );
    await assertFails(
      setDoc(doc(newCustDb, "users", "cust_new"), {
        id: "cust_new",
        phone: "+919000000000",
        branchIds: ["branch_01"],
      }),
    );
    await assertFails(
      setDoc(doc(newCustDb, "users", "cust_new"), {
        id: "cust_new",
        phone: "+919000000000",
        cityIds: ["Ahmedabad"],
      }),
    );
    await assertFails(
      setDoc(doc(newCustDb, "users", "cust_new"), {
        id: "cust_new",
        phone: "+919000000000",
        active: false,
      }),
    );
    await assertFails(
      setDoc(doc(newCustDb, "users", "cust_new"), {
        id: "cust_new",
        phone: "+919000000000",
        isDeleted: true,
      }),
    );
    await assertFails(
      setDoc(doc(newCustDb, "users", "cust_new"), {
        id: "cust_new",
        phone: "+919000000000",
        deletedAt: new Date().toISOString(),
      }),
    );
  });

  it("52. [USERS-UPDATE-ALLOWED-FIELD-ALLOW] Self can update non-protected profile fields", async () => {
    const custDb = testEnv.authenticatedContext("cust_100").firestore();
    await assertSucceeds(updateDoc(doc(custDb, "users", "cust_100"), { fullName: "Rahul P." }));
  });

  it("53. [USERS-UPDATE-PROTECTED-DENY] Self cannot update protected tenant/trust fields", async () => {
    const custDb = testEnv.authenticatedContext("cust_100").firestore();
    await assertFails(updateDoc(doc(custDb, "users", "cust_100"), { role: "brand_owner" }));
    await assertFails(updateDoc(doc(custDb, "users", "cust_100"), { branchIds: ["branch_01"] }));
    await assertFails(updateDoc(doc(custDb, "users", "cust_100"), { cityIds: ["Ahmedabad"] }));
    await assertFails(updateDoc(doc(custDb, "users", "cust_100"), { active: false }));
    await assertFails(updateDoc(doc(custDb, "users", "cust_100"), { isDeleted: true }));
    await assertFails(
      updateDoc(doc(custDb, "users", "cust_100"), { deletedAt: new Date().toISOString() }),
    );
  });

  it("54. [USERS-BRAND-ASSIGNMENT-PATH-ALLOW] Authorized brand authority retains tenant-field assignment but NOT the server-owned lifecycle fields", async () => {
    const brandDb = testEnv.authenticatedContext("brand_owner_1").firestore();
    // Tenant scope stays brand-writable (unchanged contract).
    await assertSucceeds(
      updateDoc(doc(brandDb, "users", "cust_100"), {
        branchIds: ["branch_01"],
        cityIds: ["Ahmedabad"],
      }),
    );
    // F06: `active` (suspension), `isDeleted` and `deletedAt` are SERVER-OWNED.
    // The old arm admitted any non-fcmTokens key, which is how the partner
    // "Suspend" button changed a flag that authorization now consults. Only
    // POST /auth/suspendStaff (and the server lifecycle lane) may write them.
    await assertFails(updateDoc(doc(brandDb, "users", "cust_100"), { active: false }));
    await assertFails(updateDoc(doc(brandDb, "users", "cust_100"), { isDeleted: true }));
    await assertFails(
      updateDoc(doc(brandDb, "users", "cust_100"), {
        deletedAt: new Date().toISOString(),
      }),
    );
  });

  // =========================================================================
  // 8. ORDER BIRTH IS SERVER-ONLY; NESTED PAYMENT FORGERY REMAINS DENIED
  //
  // The former client create arm allowed display payment fields but protected
  // settlement/capture bookkeeping. Order birth is now denied to every client,
  // so these probes also prevent a future create-arm regression from admitting
  // route receipts, capture amounts or paid markers.
  // =========================================================================
  it("5b. [BRANCHES-SIGNEDIN-DENY] A plain signed-in customer cannot read branches (SEC-06: restIDs/payout account)", async () => {
    const custDb = testEnv.authenticatedContext("cust_100").firestore();
    await assertFails(getDoc(doc(custDb, "branches", "branch_01")));
  });

  it("33a. [ORDERS-CREATE-NESTED-SETTLEMENT-DENY] Customer create cannot mint a nested payment.status settlement marker", async () => {
    const custDb = testEnv.authenticatedContext("cust_100").firestore();
    const base = {
      customerId: "cust_100",
      userId: "cust_100",
      branchId: "branch_01",
      status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
      totals: { grandTotal: 0 },
    };
    for (const [id, status] of [
      ["ord_evil_nested_completed", "completed"],
      ["ord_evil_nested_paid", "paid"],
    ] as const) {
      await assertFails(
        setDoc(doc(custDb, "orders", id), {
          ...base,
          payment: { method: "online", label: "Pay Online", status },
        }),
      );
    }
  });

  it("33b. [ORDERS-CREATE-SERVER-OWNED-KEYS-DENY] Customer create cannot plant POS, reconciliation or dispatch ownership keys", async () => {
    const custDb = testEnv.authenticatedContext("cust_100").firestore();
    const base = {
      customerId: "cust_100",
      userId: "cust_100",
      branchId: "branch_01",
      status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
      payment: { method: "online", label: "Pay Online", status: "pending" },
    };
    for (const [id, extra] of [
      ["ord_evil_pos", { petpoojaStatus: "Synced" }],
      ["ord_evil_recon", { reconciliation: { state: "payment_review" } }],
      ["ord_evil_dispatch", { deliveryPartner: { name: "Porter" } }],
      ["ord_evil_porter", { porterOrderId: "porter_123" }],
    ] as const) {
      await assertFails(setDoc(doc(custDb, "orders", id), { ...base, ...extra }));
    }
  });

  it("33c. [ORDERS-CREATE-PENDING-DENY] Even a normal pending payment/items/totals shape is server-only", async () => {
    const custDb = testEnv.authenticatedContext("cust_100").firestore();
    await assertFails(
      setDoc(doc(custDb, "orders", "ord_clean_pending"), {
        customerId: "cust_100",
        userId: "cust_100",
        branchId: "branch_01",
        status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
        items: [{ productId: "p1", name: "Burger", quantity: 1, unitPrice: 250 }],
        totals: { subtotal: 250, grandTotal: 275 },
        payment: { method: "online", label: "Pay Online", status: "pending" },
      }),
    );
  });

  it("33d. [ORDERS-CREATE-ZERO-PAYABLE-DENY] A ₹0 coupon order is also server-only; a client paid marker remains refused", async () => {
    const custDb = testEnv.authenticatedContext("cust_100").firestore();
    const base = {
      customerId: "cust_100",
      userId: "cust_100",
      branchId: "branch_01",
      status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
      items: [{ productId: "p1", name: "Burger", quantity: 1, unitPrice: 150 }],
      totals: { subtotal: 150, promoDiscount: 150, grandTotal: 0 },
    };
    await assertFails(
      setDoc(doc(custDb, "orders", "ord_clean_free_pending"), {
        ...base,
        payment: { method: "online", label: "Free order — no payment due", status: "pending" },
      }),
    );
    await assertFails(
      setDoc(doc(custDb, "orders", "ord_evil_free_paid"), {
        ...base,
        payment: { method: "online", label: "Paid Online (₹0)", status: "paid" },
      }),
    );
  });

  it("37d. [ORDERS-UPDATE-FULFILLMENT-IMMUTABLE] Staff cannot flip orderType to bypass delivery OTP", async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), "orders", "ord_otp_type_guard"), {
        customerId: "cust_100",
        userId: "cust_100",
        branchId: "branch_01",
        orderType: "delivery",
        fulfillment: "delivery",
        status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
        items: [],
        totals: { grandTotal: 0 },
      });
    });
    const branch1Db = testEnv.authenticatedContext("branch_owner_1").firestore();
    await assertFails(
      updateDoc(doc(branch1Db, "orders", "ord_otp_type_guard"), { orderType: "takeaway" }),
    );
    await assertFails(
      updateDoc(doc(branch1Db, "orders", "ord_otp_type_guard"), { fulfillment: "takeaway" }),
    );
  });

  it("37b. [ORDERS-CREATE-PAYMENT-SERVER-FIELDS-DENY] Customer cannot plant a Route receipt or capture fields in the nested payment map", async () => {
    const custDb = testEnv.authenticatedContext("cust_100").firestore();
    const base = {
      customerId: "cust_100",
      userId: "cust_100",
      branchId: "branch_01",
      status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
    };
    for (const [id, payment] of [
      ["ord_evil_route", { status: "pending", routeTransfer: { id: "fake" } }],
      ["ord_evil_receipt", { status: "pending", receipt: { id: "fake" } }],
      ["ord_evil_capture", { status: "pending", capturedAmountPaise: 100 }],
    ] as const) {
      await assertFails(setDoc(doc(custDb, "orders", id), { ...base, payment }));
    }
    await assertFails(
      setDoc(doc(custDb, "orders", "ord_pay_display_ok"), {
        ...base,
        payment: {
          method: "online",
          label: "Pay Online",
          status: "pending",
          transactionId: "pay_pending",
          paidAt: "2026-10-25T00:00:00.000Z",
        },
      }),
    );
  });

  it("37c. [ORDERS-CREATE-WALKIN-PAYMENT-SERVER-FIELDS-DENY] Walk-in lane payment map obeys the same allowlist", async () => {
    const branch1Db = testEnv.authenticatedContext("branch_owner_1").firestore();
    const base = {
      customerId: "cust_walkin",
      userId: "branch_owner_1",
      branchId: "branch_01",
      status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
      paymentStatus: "completed",
    };
    await assertFails(
      setDoc(doc(branch1Db, "orders", "ord_pos_evil_pay_1"), {
        ...base,
        payment: { status: "completed", routeTransfer: { id: "fake" } },
      }),
    );
    // ORDER-SECURITY-CONTRACT-R1 §A: sentinel creation moves to POST /orders/createWalkIn.
    await assertFails(
      setDoc(doc(branch1Db, "orders", "ord_pos_pay_ok"), {
        ...base,
        payment: { method: "cash", label: "Cash", status: "completed" },
      }),
    );
  });

  it("50. [ORDERS-UPDATE-ITEMS-DENY] branch_owner and branch_staff update of `items` on an order in their branch is DENIED", async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), "admins", "branch_staff_1"), {
        email: "staff1@burgonomics.com",
        role: "branch_staff",
        branchId: "branch_01",
        name: "Navrangpura Staff",
      });
    });

    const branchOwnerDb = testEnv.authenticatedContext("branch_owner_1").firestore();
    await assertFails(
      updateDoc(doc(branchOwnerDb, "orders", "order_501"), {
        items: [{ productId: "p_tamper", name: "Tampered Burger", quantity: 1, unitPrice: 1 }],
      }),
    );

    const branchStaffDb = testEnv.authenticatedContext("branch_staff_1").firestore();
    await assertFails(
      updateDoc(doc(branchStaffDb, "orders", "order_501"), {
        items: [{ productId: "p_tamper", name: "Tampered Burger", quantity: 1, unitPrice: 1 }],
      }),
    );
  });

  it("51. [ORDERS-UPDATE-DELIVERY-STATUS-DENY] branch_staff and branch_owner update of `deliveryStatus` on an order in their branch is DENIED", async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), "admins", "branch_staff_1"), {
        email: "staff1@burgonomics.com",
        role: "branch_staff",
        branchId: "branch_01",
        name: "Navrangpura Staff",
      });
    });

    const branchStaffDb = testEnv.authenticatedContext("branch_staff_1").firestore();
    await assertFails(
      updateDoc(doc(branchStaffDb, "orders", "order_501"), {
        deliveryStatus: "DELIVERED",
      }),
    );

    const branchOwnerDb = testEnv.authenticatedContext("branch_owner_1").firestore();
    await assertFails(
      updateDoc(doc(branchOwnerDb, "orders", "order_501"), {
        deliveryStatus: "OUT_FOR_DELIVERY",
      }),
    );
  });

  it("53. [ORDERS-CREATE-SERVER-ONLY] Customer and direct walk-in creates are denied", async () => {
    const custDb = testEnv.authenticatedContext("cust_100").firestore();
    await assertFails(
      setDoc(doc(custDb, "orders", "ord_create_items_cust"), {
        customerId: "cust_100",
        userId: "cust_100",
        branchId: "branch_01",
        status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
        items: [{ productId: "p1", name: "Classic Burger", quantity: 2, unitPrice: 149 }],
        totals: { subtotal: 298, grandTotal: 313 },
        payment: { method: "online", label: "Pay Online", status: "pending" },
      }),
    );

    const branchOwnerDb = testEnv.authenticatedContext("branch_owner_1").firestore();
    // ORDER-SECURITY-CONTRACT-R1 §A: sentinel creation moves to POST /orders/createWalkIn.
    await assertFails(
      setDoc(doc(branchOwnerDb, "orders", "ord_create_items_walkin"), {
        customerId: "cust_walkin",
        userId: "branch_owner_1",
        branchId: "branch_01",
        status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
        items: [{ productId: "p1", name: "Classic Burger", quantity: 1, unitPrice: 149 }],
        paymentStatus: "completed",
        total: 149,
      }),
    );
  });

  it("54. [ORDERS-UPDATE-BRAND-OWNER-BYPASS-SUPERSEDED] brand_owner protected-field patch is DENIED (DEC-01, was allowed Phase-1 baseline)", async () => {
    const brandDb = testEnv.authenticatedContext("brand_owner_1").firestore();
    // SEC-04: status itself is server-only (POST /orders/bumpStatus); the mask
    // below is asserted on non-status fields.
    await assertFails(
      updateDoc(doc(brandDb, "orders", "order_501"), {
        items: [
          { productId: "p_admin_fix", name: "Admin Adjusted Burger", quantity: 1, unitPrice: 149 },
        ],
        deliveryStatus: "ASSIGNED",
      }),
      "DEC-01: protected order fields are server-only for brand_owner too",
    );
    const devDb = testEnv.authenticatedContext("developer_1").firestore();
    await assertFails(
      updateDoc(doc(devDb, "orders", "order_501"), {
        items: [
          { productId: "p_dev_fix", name: "Dev Adjusted Burger", quantity: 1, unitPrice: 149 },
        ],
      }),
      "DEC-01: protected order fields are server-only for developer too",
    );
  });

  // SEC (anonymous public-reads audit): `app_settings` and the legacy Petpooja
  // mirrors used to be world-readable. Pin both halves of the hardened rules:
  // anonymous reads are denied, while registry-backed staff reads survive on
  // the explicitly allowlisted paths. Verifiers must use staff/Admin SDK.
  it("57. [APPSETTINGS-READ-AUTHORITY] anonymous and unknown-id reads are denied; staff can read allowlisted settings", async () => {
    const anonDb = testEnv.unauthenticatedContext().firestore();
    await assertFails(getDoc(doc(anonDb, "app_settings", "pricing")));
    await assertFails(getDocs(collection(anonDb, "app_settings")));

    const custDb = testEnv.authenticatedContext("cust_100").firestore();
    await assertFails(getDoc(doc(custDb, "app_settings", "pricing")));

    const brandDb = testEnv.authenticatedContext("brand_owner_1").firestore();
    await assertSucceeds(getDoc(doc(brandDb, "app_settings", "pricing")));
    // The docId allowlist is part of the rule: a future settings doc must not
    // silently inherit staff readability.
    await assertFails(getDoc(doc(brandDb, "app_settings", "unlisted_settings")));
  });

  it("58. [PETPOOJA-MIRROR-READ-AUTHORITY] anonymous reads of legacy catalog mirrors are denied; staff reads still work", async () => {
    const anonDb = testEnv.unauthenticatedContext().firestore();
    const brandDb = testEnv.authenticatedContext("brand_owner_1").firestore();
    const mirrors = [
      ["petpooja_categories", "cat_rules_01"],
      ["petpooja_products", "prod_rules_01"],
      ["petpooja_offers", "offer_rules_01"],
    ] as const;

    for (const [collectionName, docId] of mirrors) {
      await assertFails(getDoc(doc(anonDb, collectionName, docId)), `${collectionName} anon read`);
      await assertFails(getDocs(collection(anonDb, collectionName)), `${collectionName} anon list`);
      await assertSucceeds(getDoc(doc(brandDb, collectionName, docId)));
    }
  });
});
