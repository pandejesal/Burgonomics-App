import { readFileSync } from "fs";
import { resolve } from "path";
import { describe, it, beforeAll, afterAll, beforeEach } from "vitest";
import {
  initializeTestEnvironment,
  type RulesTestEnvironment,
  assertFails,
  assertSucceeds,
} from "@firebase/rules-unit-testing";
import { doc, setDoc, updateDoc, collection, addDoc, getDoc } from "firebase/firestore";

/**
 * Suspended staff must lose CHAT PARTICIPANT access, not only hasRole access.
 *
 * The participant arms (`uid in participantIds`) admitted any authenticated
 * caller, so a staffer suspended via users/{uid}.active=false (admins row
 * retained) could keep reading/updating threads and reading/creating
 * messages, and could still mint DMs. privilegedChatParticipantActive()
 * gates those arms: admins-row callers must pass staffActive(), while
 * customers/guest-auth (no admins row, here also no users/{uid} doc) pass
 * untouched. STAFF is a participantIds member in every fixture, so the gate
 * is the sole reason for each suspended denial below.
 */

const PROJECT_ID = "burgonomics-test-rules";
const RULES_PATH = resolve(__dirname, "../../firestore.rules");

const STAFF_UID = "chat_staff_01";
const CUSTOMER_UID = "chat_cust_01";
const PEER_UID = "chat_peer_01";
const THREAD_ID = "chat_pair_01";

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
      role: "branch_staff",
      branchId: "branch_01",
      email: "staff@fixture.test",
    });
    // No name fields: sender-name pins fall back to the exact role labels.
    await setDoc(doc(db, "users", STAFF_UID), { role: "branch_staff", active: true });
    // CUSTOMER_UID deliberately has NO admins row and NO users/{uid} doc.
    await setDoc(doc(db, "chats", THREAD_ID), {
      type: "direct",
      participantIds: [CUSTOMER_UID, STAFF_UID, PEER_UID],
      participantNames: ["Customer", "Staff Member", "Peer"],
      lastMessageText: "",
      lastMessageSender: "",
      lastMessageAt: null,
      updatedAt: null,
    });
    await setDoc(doc(db, "chats", THREAD_ID, "messages", "msg_seed"), {
      chatId: THREAD_ID,
      senderId: CUSTOMER_UID,
      senderName: "Customer",
      senderRole: "customer",
      text: "seed",
      imageUrl: null,
      orderReference: null,
      ticketReference: null,
      createdAt: new Date(),
      readBy: [CUSTOMER_UID],
    });
  });
});

const staffDb = () => env.authenticatedContext(STAFF_UID, { role: "branch_staff" }).firestore();
const customerDb = () => env.authenticatedContext(CUSTOMER_UID, { role: "customer" }).firestore();

const staffMessage = () => ({
  chatId: THREAD_ID,
  senderId: STAFF_UID,
  senderName: "Staff Member",
  senderRole: "branch_staff",
  text: "hello from staff",
  imageUrl: null,
  orderReference: null,
  ticketReference: null,
  createdAt: new Date(),
  readBy: [STAFF_UID],
});

const customerMessage = () => ({
  chatId: THREAD_ID,
  senderId: CUSTOMER_UID,
  senderName: "Customer",
  senderRole: "customer",
  text: "hello from customer",
  imageUrl: null,
  orderReference: null,
  ticketReference: null,
  createdAt: new Date(),
  readBy: [CUSTOMER_UID],
});

const dmDoc = (creatorUid: string, peerUid: string, selfName: string) => ({
  type: "direct",
  participantIds: [creatorUid, peerUid],
  // CREATE identity mask: participantNames is a MAP keyed by participant
  // id, and the creator's own entry must be their own stored/fallback name
  // ("Staff Member" for STAFF_UID, which has no stored name; "Customer"
  // for CUSTOMER_UID, which has no profile at all).
  participantNames: { [creatorUid]: selfName, [peerUid]: "Customer" },
  lastMessageText: "",
  // 'System' is a channel-create seed only; a DM preview must carry the
  // caller's own stored/fallback name.
  lastMessageSender: selfName,
  lastMessageAt: null,
  updatedAt: null,
});

async function suspendStaff(): Promise<void> {
  await env.withSecurityRulesDisabled(async (ctx) => {
    await updateDoc(doc(ctx.firestore(), "users", STAFF_UID), { active: false });
  });
}

describe("suspended staff lose chat participant access (privilegedChatParticipantActive)", () => {
  it("ACTIVE staff participant can read thread + message, update reply metadata, post, and mint a DM", async () => {
    const db = staffDb();
    await assertSucceeds(getDoc(doc(db, "chats", THREAD_ID)));
    await assertSucceeds(getDoc(doc(db, "chats", THREAD_ID, "messages", "msg_seed")));
    await assertSucceeds(
      updateDoc(doc(db, "chats", THREAD_ID), {
        lastMessageText: "hi",
        lastMessageSender: "Staff Member",
        lastMessageAt: new Date(),
        updatedAt: new Date(),
      }),
    );
    await assertSucceeds(addDoc(collection(db, "chats", THREAD_ID, "messages"), staffMessage()));
    await assertSucceeds(
      setDoc(
        doc(db, "chats", `dm_${STAFF_UID}_${PEER_UID}`),
        dmDoc(STAFF_UID, PEER_UID, "Staff Member"),
      ),
    );
  });

  it("SUSPENDED staff participant is DENIED thread read", async () => {
    await suspendStaff();
    await assertFails(getDoc(doc(staffDb(), "chats", THREAD_ID)));
  });

  it("SUSPENDED staff participant is DENIED message read", async () => {
    await suspendStaff();
    await assertFails(getDoc(doc(staffDb(), "chats", THREAD_ID, "messages", "msg_seed")));
  });

  it("SUSPENDED staff participant is DENIED thread reply-metadata update", async () => {
    await suspendStaff();
    await assertFails(
      updateDoc(doc(staffDb(), "chats", THREAD_ID), {
        lastMessageText: "hi",
        lastMessageSender: "Staff Member",
        lastMessageAt: new Date(),
        updatedAt: new Date(),
      }),
    );
  });

  it("SUSPENDED staff participant is DENIED message create", async () => {
    await suspendStaff();
    await assertFails(
      addDoc(collection(staffDb(), "chats", THREAD_ID, "messages"), staffMessage()),
    );
  });

  it("SUSPENDED staff participant is DENIED DM create", async () => {
    await suspendStaff();
    await assertFails(
      setDoc(
        doc(staffDb(), "chats", `dm_${STAFF_UID}_${PEER_UID}`),
        dmDoc(STAFF_UID, PEER_UID, "Staff Member"),
      ),
    );
  });

  it("CUSTOMER with no admins row / no users profile keeps full participant access", async () => {
    const db = customerDb();
    await assertSucceeds(getDoc(doc(db, "chats", THREAD_ID)));
    await assertSucceeds(getDoc(doc(db, "chats", THREAD_ID, "messages", "msg_seed")));
    await assertSucceeds(
      updateDoc(doc(db, "chats", THREAD_ID), {
        lastMessageText: "hi",
        lastMessageSender: "Customer",
        lastMessageAt: new Date(),
        updatedAt: new Date(),
      }),
    );
    await assertSucceeds(addDoc(collection(db, "chats", THREAD_ID, "messages"), customerMessage()));
    await assertSucceeds(
      setDoc(
        doc(db, "chats", `dm_${CUSTOMER_UID}_${PEER_UID}`),
        dmDoc(CUSTOMER_UID, PEER_UID, "Customer"),
      ),
    );
  });
});
