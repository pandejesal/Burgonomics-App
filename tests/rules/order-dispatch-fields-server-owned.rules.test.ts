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
 * G5 (session 20261129, rules verification): dispatch and hand-over fields are
 * server-owned too.
 *
 * `orderServerOwnedKeys()` already refuses the courier ids, `deliveryStatus`,
 * the OTP hash and the cash receipt. It left out the fields the SERVER reads as
 * trust signals:
 *
 *  - `deliveredAt` makes `assertDeliveryOtpOrderActive` answer
 *    DELIVERY_OTP_UNAVAILABLE, so any staff client could freeze the hand-over
 *    gate on a live delivery (and fake a delivery that never happened).
 *  - `riderName` / `riderPhone` are exactly what `hasAssignedRider` checks to
 *    refuse a customer cancellation, so a client could plant a rider that does
 *    not exist and block the customer's cancel. `dispatchStatus` is the other
 *    half of that guard.
 *  - `delivery` / `deliveryAddress` are server-written snapshots of where the
 *    food goes.
 *
 * The legitimate staff write in this test (a status/notes update) must keep
 * working, so the rules stay usable rather than merely strict.
 */

const PROJECT_ID = "burgonomics-test-rules";
const RULES_PATH = resolve(__dirname, "../../firestore.rules");

const BRANCH = "branch_01";
const BRANCH_UID = "staff_branch_01";
const ORDER = "ord_dispatch_01";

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
    await setDoc(doc(db, "admins", BRANCH_UID), {
      role: "branch_owner",
      branchId: BRANCH,
      email: "staff@fixture.test",
    });
    await setDoc(doc(db, "users", BRANCH_UID), { role: "branch_owner", active: true });
    await setDoc(doc(db, "orders", ORDER), {
      id: ORDER,
      orderId: ORDER,
      customerId: "cust_1",
      branchId: BRANCH,
      orderType: "delivery",
      fulfillment: "delivery",
      status: { code: "OUT_FOR_DELIVERY", kind: "in_progress", label: "Out for delivery" },
      deliveryStatus: "in_transit",
      paymentStatus: "paid",
      paymentChannel: "razorpay",
      payment: { method: "online", status: "captured", capturedAmountPaise: 11500 },
      totals: { grandTotal: 115 },
      items: [{ id: "p1", name: "Burger", quantity: 1, price: 115 }],
    });
  });
});

const branchDb = () => env.authenticatedContext(BRANCH_UID, { role: "branch_owner" }).firestore();

describe("dispatch and hand-over fields are server-owned (G5)", () => {
  it.each([
    ["deliveredAt", "2026-11-29T10:00:00.000Z"],
    ["riderName", "Fake Rider"],
    ["riderPhone", "+919800000000"],
    ["dispatchStatus", "rider_assigned"],
    ["delivery", { rider: "Fake Rider" }],
    ["deliveryAddress", { line1: "Somewhere else", lat: 1, lng: 1 }],
  ])("DENIES a branch staff write to %s", async (field, value) => {
    await assertFails(updateDoc(doc(branchDb(), "orders", ORDER), { [field]: value }));
  });

  it("still ALLOWS an ordinary staff update (status and notes)", async () => {
    await assertSucceeds(
      updateDoc(doc(branchDb(), "orders", ORDER), {
        notes: "left with security",
        status: { code: "OUT_FOR_DELIVERY", kind: "in_progress", label: "Out for delivery" },
      }),
    );
  });
});
