import { readFileSync } from "fs";
import { resolve } from "path";
import { describe, it, beforeAll, afterAll, beforeEach } from "vitest";
import {
  initializeTestEnvironment,
  type RulesTestEnvironment,
  assertFails,
  assertSucceeds,
} from "@firebase/rules-unit-testing";
import { doc, setDoc } from "firebase/firestore";

/**
 * Regression: the chat CREATE identity mask
 * (`chatCreateIdentityFieldsAreSafe()` on `match /chats/{chatId}`).
 *
 * A participant must not mint an official-looking room at birth:
 *  - `title` may not be a reserved staff label or carry the brand
 *    support identity ("Burgonomics Support").
 *  - `lastMessageSender` may only be the caller's raw uid
 *    (display-neutral) or the caller's OWN stored/fallback name. 'System'
 *    is a channel-create seed only: a DM preview claiming it would spoof
 *    the peer's inbox row.
 *  - `participantNames` is a map keyed by a subset of participantIds;
 *    the caller's own entry may not be a reserved/support label, and
 *    on a DM the peer entry is pinned to the peer's stored users/{uid}
 *    name when that profile has one, and may never be 'System' or the
 *    brand-support identity. (A peer's ORDINARY display name is
 *    caller-asserted in the shipped flows — the initiator writes both
 *    labels — so the rules can only verify it against a stored profile;
 *    the allowed cases below pin that.)
 *
 * Every denial varies exactly one identity field from an otherwise
 * valid DM create (deterministic dm_<creator>_<peer> id, exactly two
 * participantIds, creator among them, no branchId), so the mask is
 * the sole reason for each denial. The creator has no admins row
 * (customer arm) and a stored users/{uid} name, "Asha Creator".
 */

const PROJECT_ID = "burgonomics-test-rules";
const RULES_PATH = resolve(__dirname, "../../firestore.rules");

const CREATOR_UID = "chat_mask_creator_01";
const PEER_UID = "chat_mask_peer_01";
const CREATOR_NAME = "Asha Creator";
const PEER_NAME = "Priya Peer";
const THIRD_UID = "chat_mask_third_01";
const DM_ID = `dm_${CREATOR_UID}_${PEER_UID}`;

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
    await setDoc(doc(db, "users", CREATOR_UID), { name: CREATOR_NAME, active: true });
    await setDoc(doc(db, "users", PEER_UID), { name: PEER_NAME, active: true });
    // Neither caller has an admins row: the DM arm gated by
    // privilegedChatParticipantActive() admits customers untouched.
  });
});

const creatorDb = () => env.authenticatedContext(CREATOR_UID).firestore();

interface DmOverrides {
  title?: string;
  participantNames?: Record<string, string>;
  lastMessageSender?: string;
}

/** An otherwise-valid ordinary DM create by CREATOR_UID with PEER_UID. */
const baseDm = (overrides: DmOverrides = {}) => ({
  type: "direct_dm",
  title: PEER_NAME,
  participantIds: [CREATOR_UID, PEER_UID],
  participantNames: { [CREATOR_UID]: CREATOR_NAME, [PEER_UID]: PEER_NAME },
  lastMessageText: "",
  // The caller's own stored name: a valid preview identity on a DM. 'System'
  // is a channel seed only, covered as a denial below.
  lastMessageSender: CREATOR_NAME,
  lastMessageAt: null,
  updatedAt: null,
  ...overrides,
});

const createDm = (payload: ReturnType<typeof baseDm>) =>
  setDoc(doc(creatorDb(), "chats", DM_ID), payload);

describe("chat create mask: forged support title is denied", () => {
  it("DENIES title 'Burgonomics Support'", async () => {
    await assertFails(createDm(baseDm({ title: "Burgonomics Support" })));
  });

  it("DENIES a title carrying the brand support identity as a substring", async () => {
    await assertFails(createDm(baseDm({ title: "Burgonomics Support (Order Help)" })));
  });

  it("DENIES the reserved title 'Support'", async () => {
    await assertFails(createDm(baseDm({ title: "Support" })));
  });
});

describe("chat create mask: lastMessageSender must belong to the caller", () => {
  it("DENIES 'System' on a DM (channel-create seed only)", async () => {
    await assertFails(createDm(baseDm({ lastMessageSender: "System" })));
  });

  it("DENIES the peer's own stored name as lastMessageSender", async () => {
    await assertFails(createDm(baseDm({ lastMessageSender: PEER_NAME })));
  });

  it("DENIES 'Burgonomics Support' as lastMessageSender", async () => {
    await assertFails(createDm(baseDm({ lastMessageSender: "Burgonomics Support" })));
  });
});

describe("chat create mask: participantNames impersonation is denied", () => {
  it("DENIES the caller's own entry impersonating 'Burgonomics Support'", async () => {
    await assertFails(
      createDm(
        baseDm({
          participantNames: { [CREATOR_UID]: "Burgonomics Support", [PEER_UID]: PEER_NAME },
        }),
      ),
    );
  });

  it("DENIES the caller's own entry carrying the reserved label 'Support'", async () => {
    await assertFails(
      createDm(
        baseDm({
          participantNames: { [CREATOR_UID]: "Support", [PEER_UID]: PEER_NAME },
        }),
      ),
    );
  });

  it("DENIES a peer entry impersonating 'Burgonomics Support'", async () => {
    await assertFails(
      createDm(
        baseDm({
          participantNames: { [CREATOR_UID]: CREATOR_NAME, [PEER_UID]: "Burgonomics Support" },
        }),
      ),
    );
  });

  it("DENIES a peer entry impersonating 'System'", async () => {
    await assertFails(
      createDm(
        baseDm({
          participantNames: { [CREATOR_UID]: CREATOR_NAME, [PEER_UID]: "System" },
        }),
      ),
    );
  });

  it("DENIES a participantNames key that is not a participantId", async () => {
    await assertFails(
      createDm(
        baseDm({
          participantNames: {
            [CREATOR_UID]: CREATOR_NAME,
            [PEER_UID]: PEER_NAME,
            [THIRD_UID]: "Mallory",
          },
        }),
      ),
    );
  });
});

describe("chat create mask: legitimate stamps and ordinary DMs are allowed", () => {
  it("ALLOWS lastMessageSender set to the caller's own stored name", async () => {
    await assertSucceeds(createDm(baseDm({ lastMessageSender: CREATOR_NAME })));
  });

  it("ALLOWS lastMessageSender set to the caller's raw uid", async () => {
    await assertSucceeds(createDm(baseDm({ lastMessageSender: CREATOR_UID })));
  });
});
