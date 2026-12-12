/**
 * Part F: re-linking preserved academic records after self-deletion
 * + re-registration with the same email + student ID.
 *
 * Handler-level tests against the host PGLite DB (all migrations)
 * driving the REAL flows: self-deletion
 * (`requestStudentSelfDeletionImpl`), fresh re-registration
 * (`registerStudent`), admin approval (request → 'approved', the
 * state the decision path leaves), activation link open, OTP issue
 * (capture email) and `verifyActivationOtp` — the transaction that
 * re-links. No live DB, no production data; synthetic identities
 * only (`@e2e-test.example`).
 *
 * Covered: same email + ID → enrollments / published results / CGPA
 * visible under the NEW account after activation (and NOT before
 * activation); audit row with counts and no PII; idempotent re-run;
 * mismatched student ID links nothing; mismatched email links
 * nothing; identity-key conflicts on the new account are left
 * parked on the old account (never overwritten/deleted) while
 * non-conflicting rows still move.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createTestPglite, type TestPglite } from "../test-pglite.ts";
import type { DbPort } from "./register.server.ts";
import { registerStudent } from "./register.server.ts";
import { requestStudentSelfDeletionImpl } from "./self-deletion.server.ts";
import {
  relinkPreservedRecordsAfterSelfDeletion,
  SELF_DELETION_RECORDS_RELINKED_ACTION,
} from "./self-deletion-relink.server.ts";
import { issueActivationToken, openActivationLink } from "./activation.server.ts";
import {
  __resetRateLimitsForTests,
  issueActivationOtp,
  verifyActivationOtp,
} from "./activation-otp.server.ts";
import { DELETION_CONFIRMATION_TEXT } from "../faculty/deletion-constants.ts";
import type { EmailAdapter, EmailMessage } from "../email.server.ts";

const PASSWORD = "CorrectPassword123";
const EMAIL = "returning@e2e-test.example";
const STUDENT_ID = "232-115-310";

let t: TestPglite;
let db: DbPort;
let transact: <T>(fn: (db: DbPort) => Promise<T>) => Promise<T>;
let adminId: string;
let sentMail: EmailMessage[];

const captureEmail: EmailAdapter = {
  async send(msg: EmailMessage) {
    sentMail.push(msg);
    return { messageId: `capture-${sentMail.length}` };
  },
};

beforeEach(async () => {
  __resetRateLimitsForTests();
  sentMail = [];
  t = await createTestPglite();
  db = {
    query: async (text, params = []) =>
      (await t.sql.query(text, params)) as Record<string, unknown>[],
  };
  transact = async <T>(fn: (db: DbPort) => Promise<T>): Promise<T> =>
    t.pg.transaction(async (txc) => {
      const txDb: DbPort = {
        query: async (text, params = []) =>
          (await txc.query(text, params)).rows as Record<string, unknown>[],
      };
      return fn(txDb);
    });
  adminId = randomUUID();
  await t.pg.exec(`
    insert into "user"(id, name, email, "emailVerified") values
      ('${adminId}','Test Admin','admin@e2e-test.example', true);
    insert into admin_roles(user_id, role, university) values
      ('${adminId}','platform_admin', null);
    insert into departments(id, name, code) values ('d1','CSE','CSE');
    insert into programs(id, department_id, name, code) values ('p1','d1','BSc CSE','BSC-CSE');
    insert into batches(id, program_id, batch_no, name) values ('b60','p1',60,'60th');
    insert into sections(id, batch_id, name) values ('s60a','b60','A');
    insert into academic_sessions(id, name, term, year, status) values ('as1','Autumn 2026','Autumn',2026,'active');
    insert into semesters(id, academic_session_id, name, year_no, term_no) values
      ('sem1','as1','3rd year 1st term',3,1), ('sem2','as1','3rd year 2nd term',3,2);
    insert into courses(id, code, title, short_form, credit) values
      ('c-ai','CSE-401','Artificial Intelligence','AI',3),
      ('c-db','CSE-402','Database Systems','DB',3);
    insert into course_offerings(id, course_id, academic_session_id, batch_id, section_id) values
      ('o-ai','c-ai','as1','b60','s60a'), ('o-db','c-db','as1','b60','s60a');
    insert into result_uploads(id, uploaded_by, original_filename, storage_key, academic_session_id, semester_id, status)
      values ('up-1','${adminId}','result.pdf','result-uploads/up-1.pdf','as1','sem1','published');
  `);
});

/** Seed an ACTIVE student with preserved academic history. */
async function seedActiveStudentWithHistory(): Promise<string> {
  const userId = randomUUID();
  const now = new Date().toISOString();
  await t.pg.exec(`
    insert into "user"(id, name, email, "emailVerified", "createdAt", "updatedAt") values
      ('${userId}','Returning Student','${EMAIL}',true,'${now}','${now}');
    insert into student_profiles(user_id, full_name, phone, personal_email, university, department, batch, student_id, status, created_at, updated_at) values
      ('${userId}','Returning Student','01712345678','${EMAIL}','Metropolitan University','CSE','60','${STUDENT_ID}','active','${now}','${now}');
    insert into verification_requests(id, user_id, status, submitted_at) values
      ('req-${userId}','${userId}','active','${now}');
    insert into enrollments(id, student_user_id, course_offering_id, batch_id, section_id, status) values
      ('e-ai-${userId}','${userId}','o-ai','b60','s60a','completed'),
      ('e-db-${userId}','${userId}','o-db','b60','s60a','enrolled');
    insert into result_records(id, result_upload_id, student_user_id, student_id_raw, course_id, course_code_raw, course_title_raw, credit, letter_grade, grade_point, status, semester_id, academic_session_id, attempt_no, match_status, is_published, published_at) values
      ('rr-ai-${userId}','up-1','${userId}','${STUDENT_ID}','c-ai','CSE-401','Artificial Intelligence',3,'A','4','regular','sem1','as1',1,'matched',true,'${now}'),
      ('rr-db-${userId}','up-1','${userId}','${STUDENT_ID}','c-db','CSE-402','Database Systems',3,'A-','3.7','regular','sem2','as1',1,'matched',true,'${now}');
    insert into cgpa_records(id, student_user_id, academic_session_id, semester_id, credits_attempted, credits_completed, gpa, cgpa, is_finalized) values
      ('cg-1-${userId}','${userId}','as1','sem1',3,3,'4','4',true),
      ('cg-2-${userId}','${userId}','as1','sem2',3,3,'3.7','3.85',true);
  `);
  return userId;
}

async function deleteStudent(userId: string) {
  return requestStudentSelfDeletionImpl(
    userId,
    { password: PASSWORD, confirmation: DELETION_CONFIRMATION_TEXT },
    {
      db,
      transact,
      storage: { delete: async () => {} },
      verifyPassword: async () => true,
    },
  );
}

function registrationInput(overrides: Record<string, unknown> = {}) {
  return {
    fullName: "Returning Student",
    studentId: STUDENT_ID,
    department: "CSE",
    batch: "60",
    phone: "01712345678",
    personalEmail: EMAIL,
    password: PASSWORD,
    confirmPassword: PASSWORD,
    ...overrides,
  };
}

/** Admin approval (request → 'approved') + activation link + OTP verify. */
async function approveAndActivate(userId: string, verificationRequestId: string, email: string) {
  await t.sql.query(
    `update verification_requests set status = 'approved' where id = $1`,
    [verificationRequestId],
  );
  const voidTx = async (fn: (db: DbPort) => Promise<void>): Promise<void> => {
    await transact(fn);
  };
  const linkToken = await issueActivationToken(verificationRequestId, userId, {
    db,
    tx: voidTx,
  });
  const opened = await openActivationLink(linkToken, { db, tx: transact });
  await issueActivationOtp(
    { userId, email },
    { db, email: captureEmail, tx: voidTx },
  );
  const code = /(\d{6})/.exec(sentMail[sentMail.length - 1]?.text ?? "")?.[1];
  assert.ok(code, "activation OTP email must carry a 6-digit code");
  return verifyActivationOtp(
    { sessionToken: opened.sessionToken, code },
    { db, tx: transact },
  );
}

async function owners(table: string): Promise<Record<string, string>> {
  const rows = await t.sql.query<{ id: string; student_user_id: string }>(
    `select id, student_user_id from ${table} order by id`,
  );
  return Object.fromEntries(rows.map((r) => [r.id, r.student_user_id]));
}

async function relinkAuditRows() {
  return t.sql.query<{ actor_user_id: string; target_user_id: string; metadata: unknown }>(
    `select actor_user_id, target_user_id, metadata from audit_logs where action = $1 order by created_at`,
    [SELF_DELETION_RECORDS_RELINKED_ACTION],
  );
}

describe("self-deletion re-linking (Part F)", () => {
  it("delete → re-register same email+ID → approve+activate → history under new account", async () => {
    const oldUserId = await seedActiveStudentWithHistory();
    await deleteStudent(oldUserId);
    // Preserved rows still sit on the deleted account.
    assert.equal((await owners("enrollments"))[`e-ai-${oldUserId}`], oldUserId);

    const re = await registerStudent(registrationInput(), { db: transact });
    assert.notEqual(re.userId, oldUserId);
    assert.equal(re.status, "pending_review");
    // Registration alone links nothing.
    assert.equal((await owners("result_records"))[`rr-ai-${oldUserId}`], oldUserId);

    await approveAndActivate(re.userId, re.verificationRequestId, EMAIL);

    const profile = (
      await t.sql.query<{ status: string }>(
        `select status from student_profiles where user_id = $1`,
        [re.userId],
      )
    )[0];
    assert.equal(profile?.status, "active");
    for (const table of ["enrollments", "result_records", "cgpa_records"]) {
      const map = await owners(table);
      assert.deepEqual(
        Object.values(map),
        [re.userId, re.userId],
        `${table} must all belong to the new account`,
      );
    }
    // Published results are visible to the new active profile.
    const visible = await t.sql.query(
      `select rr.id from result_records rr
         join student_profiles sp on sp.user_id = rr.student_user_id and sp.status = 'active'
        where rr.student_user_id = $1 and rr.is_published = true`,
      [re.userId],
    );
    assert.equal(visible.length, 2);

    const audits = await relinkAuditRows();
    assert.equal(audits.length, 1);
    assert.equal(audits[0].target_user_id, re.userId);
    const metadata = audits[0].metadata as Record<string, unknown>;
    assert.deepEqual(metadata.previousUserIds, [oldUserId]);
    assert.deepEqual(metadata.cycleNos, [1]);
    assert.equal(metadata.enrollmentsRelinked, 2);
    assert.equal(metadata.resultsRelinked, 2);
    assert.equal(metadata.cgpaRelinked, 2);
    assert.equal(metadata.enrollmentsSkipped, 0);
    // Q-005: no PII in audit metadata.
    const metadataJson = JSON.stringify(metadata);
    assert.ok(!metadataJson.includes(EMAIL), "audit metadata must not contain the email");
    assert.ok(!metadataJson.includes(STUDENT_ID), "audit metadata must not contain the student ID");
    assert.ok(!metadataJson.includes("Returning Student"));

    // Idempotent: a second run moves nothing and adds no audit row.
    const again = await transact((tx) =>
      relinkPreservedRecordsAfterSelfDeletion(tx, re.userId),
    );
    assert.equal(again.enrollmentsRelinked, 0);
    assert.equal(again.resultsRelinked, 0);
    assert.equal(again.cgpaRelinked, 0);
    assert.equal((await relinkAuditRows()).length, 1);
  });

  it("mismatched student ID (same email) links nothing", async () => {
    const oldUserId = await seedActiveStudentWithHistory();
    await deleteStudent(oldUserId);
    const re = await registerStudent(
      registrationInput({ studentId: "232-115-311" }),
      { db: transact },
    );
    await approveAndActivate(re.userId, re.verificationRequestId, EMAIL);
    for (const table of ["enrollments", "result_records", "cgpa_records"]) {
      assert.deepEqual(Object.values(await owners(table)), [oldUserId, oldUserId]);
    }
    assert.equal((await relinkAuditRows()).length, 0);
  });

  it("mismatched email (same student ID) links nothing", async () => {
    const oldUserId = await seedActiveStudentWithHistory();
    await deleteStudent(oldUserId);
    const otherEmail = "someone-else@e2e-test.example";
    const re = await registerStudent(
      registrationInput({ personalEmail: otherEmail }),
      { db: transact },
    );
    await approveAndActivate(re.userId, re.verificationRequestId, otherEmail);
    for (const table of ["enrollments", "result_records", "cgpa_records"]) {
      assert.deepEqual(Object.values(await owners(table)), [oldUserId, oldUserId]);
    }
    assert.equal((await relinkAuditRows()).length, 0);
  });

  it("identity-key conflicts stay parked on the old account; the rest still move", async () => {
    const oldUserId = await seedActiveStudentWithHistory();
    await deleteStudent(oldUserId);
    const re = await registerStudent(registrationInput(), { db: transact });
    // Before activation the new account already acquired rows with
    // the same identity keys as one preserved row in each table
    // (e.g. admin enrolled / result matched to the new account).
    const now = new Date().toISOString();
    await t.pg.exec(`
      insert into enrollments(id, student_user_id, course_offering_id, batch_id, section_id, status) values
        ('e-ai-new','${re.userId}','o-ai','b60','s60a','enrolled');
      insert into result_records(id, result_upload_id, student_user_id, student_id_raw, course_id, course_code_raw, course_title_raw, credit, letter_grade, grade_point, status, semester_id, academic_session_id, attempt_no, match_status, is_published, published_at) values
        ('rr-ai-new','up-1','${re.userId}','${STUDENT_ID}','c-ai','CSE-401','Artificial Intelligence',3,'B','3','regular','sem1','as1',1,'matched',true,'${now}');
      insert into cgpa_records(id, student_user_id, academic_session_id, semester_id, credits_attempted, credits_completed, gpa, cgpa, is_finalized) values
        ('cg-1-new','${re.userId}','as1','sem1',3,3,'3','3',true);
    `);

    await approveAndActivate(re.userId, re.verificationRequestId, EMAIL);

    // Conflicting preserved rows untouched on the old account,
    // new account's own rows untouched, non-conflicting rows moved.
    assert.deepEqual(await owners("enrollments"), {
      [`e-ai-${oldUserId}`]: oldUserId,
      [`e-db-${oldUserId}`]: re.userId,
      "e-ai-new": re.userId,
    });
    assert.deepEqual(await owners("result_records"), {
      [`rr-ai-${oldUserId}`]: oldUserId,
      [`rr-db-${oldUserId}`]: re.userId,
      "rr-ai-new": re.userId,
    });
    assert.deepEqual(await owners("cgpa_records"), {
      [`cg-1-${oldUserId}`]: oldUserId,
      [`cg-2-${oldUserId}`]: re.userId,
      "cg-1-new": re.userId,
    });
    // The new account's conflicting result was not overwritten.
    const kept = (
      await t.sql.query<{ letter_grade: string }>(
        `select letter_grade from result_records where id = 'rr-ai-new'`,
      )
    )[0];
    assert.equal(kept?.letter_grade, "B");

    const audits = await relinkAuditRows();
    assert.equal(audits.length, 1);
    const metadata = audits[0].metadata as Record<string, unknown>;
    assert.equal(metadata.enrollmentsRelinked, 1);
    assert.equal(metadata.enrollmentsSkipped, 1);
    assert.equal(metadata.resultsRelinked, 1);
    assert.equal(metadata.resultsSkipped, 1);
    assert.equal(metadata.cgpaRelinked, 1);
    assert.equal(metadata.cgpaSkipped, 1);

    // Idempotent re-run: parked rows stay parked, no second audit.
    const again = await transact((tx) =>
      relinkPreservedRecordsAfterSelfDeletion(tx, re.userId),
    );
    assert.equal(again.enrollmentsRelinked, 0);
    assert.equal(again.enrollmentsSkipped, 1);
    assert.equal((await relinkAuditRows()).length, 1);
  });
});
