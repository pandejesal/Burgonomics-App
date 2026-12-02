import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from "@firebase/rules-unit-testing";
import { doc, setDoc, Timestamp } from "firebase/firestore";

/**
 * branch_announcements — the SHAPE of the real client payload.
 *
 * `branchAnnouncementShape()` gates create on `keys().hasOnly([...])`. The
 * partner app's only writer (src/hooks/useBranches.ts broadcastLaunchAlert,
 * addDoc ~272-280) sends seven keys, and `fanoutStatus: 'sent'` is one of them:
 * the row is written AFTER the push server accepted the fan-out, and it records
 * that fact. While `fanoutStatus` was absent from the allowlist, the audit row
 * could never be created at all — the deny was invisible because the flow was
 * unreachable. Widening the allowlist is not enough on its own: the value is
 * bound to `'sent'`, so a row claiming an outcome is still refused.
 *
 * PRE-CHANGE PROOF: case 1 below FAILS against the rules before this change
 * (the seven-key payload is denied by `hasOnly`); cases 2-4 fail both before and
 * after, i.e. the fix moved exactly one case, from DENY to ALLOW.
 */

const projectId = "burgonomics-test-rules";
const rootRulesPath = process.env.CANDIDATE_RULES_PATH ?? "firestore.rules";
const hash = (value: Buffer) => createHash("sha256").update(value).digest("hex");

const OWNER_UID = "branch_owner_1";
const OWN_BRANCH = "branch_01";
const OTHER_BRANCH = "branch_02";

/** Verbatim shape of the shipped partner payload, minus nothing. */
const clientPayload = (branchId: string) => ({
  branchId,
  branchName: "Burgonomics Navrangpura",
  title: "Launch day",
  body: "Counters open 11:00-23:00",
  targetTopic: `upcoming_${branchId}`,
  fanoutStatus: "sent",
  createdAt: Timestamp.now(),
});

describe("branch_announcements client payload shape", () => {
  let environment: RulesTestEnvironment;

  beforeAll(async () => {
    const candidate = readFileSync(rootRulesPath);
    expect(hash(readFileSync("firestore.rules"))).toBe(hash(candidate));
    environment = await initializeTestEnvironment({
      projectId,
      firestore: {
        rules: candidate.toString("utf8"),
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
        setDoc(doc(db, "admins", OWNER_UID), { role: "branch_owner", branchId: OWN_BRANCH }),
        // F06: staff authorization is fail-closed on `users/{uid}.active`.
        setDoc(doc(db, "users", OWNER_UID), { role: "branch_owner", active: true }),
      ]);
    });
  });

  const db = () => environment.authenticatedContext(OWNER_UID).firestore();

  it("accepts the exact useBranches.ts payload for the caller's own branch", async () => {
    await assertSucceeds(
      setDoc(doc(db(), "branch_announcements", "ann_own_branch"), clientPayload(OWN_BRANCH)),
    );
  });

  it("denies a fanoutStatus the app never writes", async () => {
    await assertFails(
      setDoc(doc(db(), "branch_announcements", "ann_bogus_fanout"), {
        ...clientPayload(OWN_BRANCH),
        fanoutStatus: "bogus",
      }),
    );
  });

  it("denies any key outside the client allowlist", async () => {
    await assertFails(
      setDoc(doc(db(), "branch_announcements", "ann_extra_key"), {
        ...clientPayload(OWN_BRANCH),
        priority: 9,
      }),
    );
  });

  it("denies a payload whose topic aims at another branch's subscribers", async () => {
    // branchId says the caller's own outlet, so ownsBranch() passes; the fan-out
    // topic is the hijack and must be refused by the topic binding alone.
    await assertFails(
      setDoc(doc(db(), "branch_announcements", "ann_foreign_topic"), {
        ...clientPayload(OWN_BRANCH),
        targetTopic: `upcoming_${OTHER_BRANCH}`,
      }),
    );
  });
});
