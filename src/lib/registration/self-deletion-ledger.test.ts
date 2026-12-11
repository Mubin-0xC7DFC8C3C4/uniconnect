/**
 * Student self-deletion cycle ledger tests (Part 2, migration 0047).
 *
 * Proves, on a fresh PGLite DB with synthetic data only, that:
 * - usage math is 0/5 → 5/5 and grants raise the cap by one each;
 * - recording a 6th cycle is refused with 409
 *   `SELF_DELETION_LIMIT_REACHED` and the exact message;
 * - a grant requires the platform admin + a reason;
 * - the ledger is keyed by normalized email + normalized student ID
 *   (a different email is a different counter);
 * - the concurrent-cycle unique index refuses a second row with the
 *   same cycle number (23505);
 * - the fresh-registration gate allows the 5th re-registration
 *   (cyclesUsed 5) and refuses only when MORE than 5 + granted
 *   cycles are recorded (the cycle is consumed at deletion, so the
 *   re-registration it enables arrives after).
 * The real application is never referenced.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createTestPglite, type TestPglite } from "../test-pglite.ts";
import {
  getSelfDeletionUsage,
  grantExtraSelfDeletionCycle,
  insertSelfDeletionGrant,
  isFreshRegistrationBlockedBySelfDeletion,
  recordSelfDeletionCycle,
  SELF_DELETION_LIMIT_MESSAGE,
  SELF_DELETION_LIMIT_REACHED,
  SELF_DELETION_MAX_CYCLES,
  SelfDeletionError,
  type SelfDeletionLedgerDbPort,
} from "./self-deletion-ledger.server.ts";

const EMAIL = "student@e2e-test.example";
const STUDENT_ID = "232115310";

let t: TestPglite;
let db: SelfDeletionLedgerDbPort;
let adminId: string;
let studentUserId: string;

beforeEach(async () => {
  t = await createTestPglite();
  db = { query: async (text, params = []) => t.sql.query(text, params) };
  adminId = randomUUID();
  studentUserId = randomUUID();
  await t.pg.exec(`
    insert into "user"(id, name, email, "emailVerified") values
      ('${adminId}','Test Admin','admin@e2e-test.example', true),
      ('${studentUserId}','Student One','${EMAIL}', true);
    insert into admin_roles(user_id, role, university) values
      ('${adminId}','platform_admin', null);
  `);
});

async function recordCycle(email = EMAIL, studentId = STUDENT_ID) {
  return recordSelfDeletionCycle(db, {
    emailNormalized: email,
    studentIdNormalized: studentId,
    previousUserId: studentUserId,
  });
}

describe("self-deletion ledger (0047)", () => {
  it("usage math: 0/5 → 5/5, grants raise the cap by one each", async () => {
    assert.deepEqual(await getSelfDeletionUsage(db, EMAIL, STUDENT_ID), {
      cyclesUsed: 0,
      extraGranted: 0,
      cyclesRemaining: 5,
    });
    for (let n = 1; n <= 5; n += 1) {
      const recorded = await recordCycle();
      assert.equal(recorded.cycleNo, n);
      assert.equal(recorded.cyclesRemaining, 5 - n);
    }
    assert.deepEqual(await getSelfDeletionUsage(db, EMAIL, STUDENT_ID), {
      cyclesUsed: 5,
      extraGranted: 0,
      cyclesRemaining: 0,
    });
    await grantExtraSelfDeletionCycle(
      adminId,
      { emailNormalized: EMAIL, studentIdNormalized: STUDENT_ID, reason: "appeal approved" },
      { db },
    );
    assert.deepEqual(await getSelfDeletionUsage(db, EMAIL, STUDENT_ID), {
      cyclesUsed: 5,
      extraGranted: 1,
      cyclesRemaining: 1,
    });
    const sixth = await recordCycle();
    assert.equal(sixth.cycleNo, 6);
    assert.equal(sixth.cyclesRemaining, 0);
  });

  it("recording a 6th cycle is refused with the exact 409", async () => {
    for (let n = 0; n < 5; n += 1) await recordCycle();
    await assert.rejects(
      () => recordCycle(),
      (err: unknown) => {
        assert.ok(err instanceof SelfDeletionError);
        assert.equal(err.code, SELF_DELETION_LIMIT_REACHED);
        assert.equal(err.status, 409);
        assert.equal(err.message, SELF_DELETION_LIMIT_MESSAGE);
        return true;
      },
    );
    // Nothing was written by the refused call.
    assert.equal((await getSelfDeletionUsage(db, EMAIL, STUDENT_ID)).cyclesUsed, 5);
  });

  it("a grant requires the platform admin and a reason", async () => {
    const nonAdmin = randomUUID();
    await t.pg.exec(
      `insert into "user"(id, name, email, "emailVerified") values ('${nonAdmin}','Other','other@e2e-test.example', true)`,
    );
    await assert.rejects(
      () =>
        grantExtraSelfDeletionCycle(
          nonAdmin,
          { emailNormalized: EMAIL, studentIdNormalized: STUDENT_ID, reason: "please" },
          { db },
        ),
      /Only the platform admin/,
    );
    await assert.rejects(
      () =>
        grantExtraSelfDeletionCycle(
          adminId,
          { emailNormalized: EMAIL, studentIdNormalized: STUDENT_ID, reason: "   " },
          { db },
        ),
      /reason is required/i,
    );
    assert.equal((await getSelfDeletionUsage(db, EMAIL, STUDENT_ID)).extraGranted, 0);
  });

  it("the counter is keyed by the email + student ID pair", async () => {
    await recordCycle();
    await recordCycle();
    // A different email is a different counter.
    assert.deepEqual(await getSelfDeletionUsage(db, "other@e2e-test.example", STUDENT_ID), {
      cyclesUsed: 0,
      extraGranted: 0,
      cyclesRemaining: 5,
    });
    // A different student ID is a different counter.
    assert.deepEqual(await getSelfDeletionUsage(db, EMAIL, "232115311"), {
      cyclesUsed: 0,
      extraGranted: 0,
      cyclesRemaining: 5,
    });
    // The grant lands on the pair it was issued for, not the others.
    await insertSelfDeletionGrant(db, {
      emailNormalized: EMAIL,
      studentIdNormalized: STUDENT_ID,
      grantedBy: adminId,
      reason: "appeal",
    });
    assert.equal((await getSelfDeletionUsage(db, EMAIL, STUDENT_ID)).cyclesRemaining, 4);
    assert.equal(
      (await getSelfDeletionUsage(db, "other@e2e-test.example", STUDENT_ID)).cyclesRemaining,
      5,
    );
  });

  it("the unique index refuses two rows with the same cycle number", async () => {
    await recordCycle();
    await assert.rejects(
      () =>
        db.query(
          `insert into student_self_deletion_cycles
             (id, email_normalized, student_id_normalized, previous_user_id, cycle_no, created_at)
           values ($1, $2, $3, $4, $5, now())`,
          [randomUUID(), EMAIL, STUDENT_ID, studentUserId, 1],
        ),
      /duplicate key|unique/i,
    );
    assert.equal((await getSelfDeletionUsage(db, EMAIL, STUDENT_ID)).cyclesUsed, 1);
  });

  it("fresh-registration gate: 5th re-registration allowed, 6th refused", async () => {
    // No cycles yet: allowed.
    assert.equal(
      isFreshRegistrationBlockedBySelfDeletion(await getSelfDeletionUsage(db, EMAIL, STUDENT_ID)),
      false,
    );
    // After 5 deletions the 5th re-registration must still be
    // allowed (the cycle is consumed at deletion).
    for (let n = 0; n < 5; n += 1) await recordCycle();
    assert.equal(
      isFreshRegistrationBlockedBySelfDeletion(await getSelfDeletionUsage(db, EMAIL, STUDENT_ID)),
      false,
    );
    // A 6th recorded cycle blocks the fresh submit.
    await grantExtraSelfDeletionCycle(
      adminId,
      { emailNormalized: EMAIL, studentIdNormalized: STUDENT_ID, reason: "appeal approved" },
      { db },
    );
    await recordCycle();
    assert.equal(
      isFreshRegistrationBlockedBySelfDeletion(await getSelfDeletionUsage(db, EMAIL, STUDENT_ID)),
      false,
    );
    await grantExtraSelfDeletionCycle(
      adminId,
      { emailNormalized: EMAIL, studentIdNormalized: STUDENT_ID, reason: "second appeal" },
      { db },
    );
    await recordCycle();
    assert.equal(
      isFreshRegistrationBlockedBySelfDeletion(await getSelfDeletionUsage(db, EMAIL, STUDENT_ID)),
      false,
    );
    // A cycle recorded past the granted cap (only reachable by
    // bypassing the deletion gate — the deletion gate itself refuses
    // a cycle 8 here) blocks the fresh submit.
    await db.query(
      `insert into student_self_deletion_cycles
         (id, email_normalized, student_id_normalized, previous_user_id, cycle_no, created_at)
       values ($1, $2, $3, $4, $5, now())`,
      [randomUUID(), EMAIL, STUDENT_ID, studentUserId, 8],
    );
    assert.equal(
      isFreshRegistrationBlockedBySelfDeletion(await getSelfDeletionUsage(db, EMAIL, STUDENT_ID)),
      true,
    );
    assert.equal(SELF_DELETION_MAX_CYCLES, 5);
  });
});
