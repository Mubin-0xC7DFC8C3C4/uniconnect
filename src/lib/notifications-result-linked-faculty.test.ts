/**
 * Result-publish notifications to LINKED faculty (Phase 2D, A12).
 *
 * `resolveResultRecipients` notifies the students whose records are
 * in the upload (existing behaviour) AND the faculty linked to the
 * affected offerings — mirroring what Phase 2C did for routine
 * publish. Proven against a throwaway PGlite with the REAL publish
 * implementation:
 * - a faculty member linked only via the 0022 `fac_section_courses`
 *   link is notified (in-app + outbox) on publish, even when the
 *   offering carries no faculty pointer;
 * - a faculty member reachable by two paths is notified exactly once
 *   (no duplicate notification, no duplicate email);
 * - a faculty member linked to a DIFFERENT offering is not notified;
 * - the students in the upload are still notified;
 * - the publish itself never depends on the notification (covered by
 *   notifications.test.ts — not re-proven here).
 *
 * All data is synthetic (*.e2e-test.example). No production data.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createTestPglite, type TestPglite } from "./test-pglite.ts";
import type { DbPort } from "./registration/register.server.ts";
import {
  createResultUploadImpl,
  publishResultsImpl,
  type ResultStorage,
} from "./results/admin.server.ts";
import { resolveResultRecipients } from "./notifications.server.ts";

const ADMIN = "admin-1";
const FAC_LINKED = "fac-linked";
const FAC_OTHER = "fac-other";

let t: TestPglite;
let db: DbPort;


/** Transaction runner over the test PGLite (mirrors withTransaction). */
async function tx<T>(fn: (txDb: DbPort) => Promise<T>): Promise<T> {
  return t.pg.transaction(async (txc) => {
    const txDb: DbPort = {
      query: async (text, params = []) =>
        (await txc.query(text, params)).rows as Record<string, unknown>[],
    };
    return fn(txDb);
  });
}

async function seed() {
  t = await createTestPglite();
  db = { query: async (text, params = []) => t.sql.query(text, params) };
  await t.pg.exec(`
    insert into "user"(id, name, email, "emailVerified") values
      ('${ADMIN}','Admin','admin@e2e-test.example', true),
      ('stu-a','Student A','a@e2e-test.example', true),
      ('${FAC_LINKED}','Linked Faculty','linked@e2e-test.example', true),
      ('${FAC_OTHER}','Other Faculty','other@e2e-test.example', true);
    insert into admin_roles(user_id, role, university) values ('${ADMIN}','platform_admin', null);
    insert into student_profiles(user_id, full_name, phone, personal_email, university, department, batch, student_id, status)
      values ('stu-a','Student A','01000000001','a@e2e-test.example','Metropolitan University','CSE','60','232-115-001','active');
    -- Host profiles exist for both faculty, but NEITHER offering
    -- points at a faculty member: the link is the only connection.
    insert into faculty_profiles(id, user_id, short_form, approval_status)
      values ('fp-linked','${FAC_LINKED}','LNK','APPROVED'),
             ('fp-other','${FAC_OTHER}','OTH','APPROVED');
    insert into departments(id, name, code) values ('d1','CSE','CSE');
    insert into programs(id, department_id, name, code) values ('p1','d1','BSc CSE','BSC-CSE');
    insert into batches(id, program_id, batch_no, name) values ('b60','p1',60,'60th');
    insert into sections(id, batch_id, name) values ('s60a','b60','A'), ('s60b','b60','B');
    insert into academic_sessions(id, name, term, year, status) values ('as1','Spring 2026','Spring',2026,'active');
    insert into semesters(id, academic_session_id, name, year_no, term_no) values ('sem1','as1','3rd year 1st term',3,1);
    insert into courses(id, code, title, short_form, credit) values
      ('c-134','CSE-134','Data Structure Lab','DSP','1.5');
    insert into course_offerings(id, course_id, academic_session_id, batch_id, section_id, semester_id, faculty_profile_id)
      values ('o-134-a','c-134','as1','b60','s60a','sem1',NULL),
             ('o-134-b','c-134','as1','b60','s60b','sem1',NULL);
    insert into enrollments(id, student_user_id, course_offering_id, batch_id, section_id, status)
      values ('e-a','stu-a','o-134-a','b60','s60a','enrolled');
    insert into fac_faculty_profiles(id, user_id, designation, department, approval_status, created_at, updated_at)
      values ('ff-linked','${FAC_LINKED}','Lecturer','CSE','APPROVED',now(),now()),
             ('ff-other','${FAC_OTHER}','Lecturer','CSE','APPROVED',now(),now());
    -- 0022 links: linked faculty -> o-134-a; other faculty -> o-134-b.
    insert into fac_section_courses(id, faculty_profile_id, course_code, course_title, batch_ref, batch_label, section_ref, section_label, course_offering_id, max_assignment_marks, max_project_marks, max_others_marks, max_attendance_marks, active, created_by, created_at, updated_at)
      values ('sc-linked','ff-linked','CSE-134','Data Structure Lab','b60','60','s60a','A','o-134-a',10,15,5,10,true,'${ADMIN}',now(),now()),
             ('sc-other','ff-other','CSE-134','Data Structure Lab','b60','60','s60b','B','o-134-b',10,15,5,10,true,'${ADMIN}',now(),now());
  `);
}

function fakeStorage(): ResultStorage {
  return {
    put: async () => undefined,
    get: async () => ({ body: new Uint8Array(Buffer.from("%PDF-1.4 fake")), contentType: "application/pdf" }),
  };
}

async function makeUploadWithRecord(): Promise<string> {
  const { uploadId } = await createResultUploadImpl(
    ADMIN,
    { filename: "r.pdf", base64: Buffer.from("%PDF-1.4 fake").toString("base64") },
    { db, storage: fakeStorage() },
  );
  // The upload's session + semester are set by extraction; this test bypasses it, so it links as1/sem1 directly.
  await t.pg.exec(`update result_uploads set academic_session_id = 'as1', semester_id = 'sem1' where id = '${uploadId}'`);
  await t.pg.exec(
    `insert into result_records(id, result_upload_id, student_user_id, student_id_raw, course_id, course_code_raw, letter_grade, grade_point, status, semester_id, academic_session_id, attempt_no, match_status, is_published)
       values ('rr-1','${uploadId}','stu-a','232-115-001','c-134','CSE-134','A-','3.5','regular','sem1','as1',1,'matched',false)`,
  );
  return uploadId;
}

async function countNotifications(userId: string): Promise<number> {
  const rows = await t.sql.query<{ n: number }>(
    `select count(*)::int as n from notifications where user_id = $1 and type = 'result_published'`,
    [userId],
  );
  return Number(rows[0]?.n ?? 0);
}

async function countOutbox(recipient: string): Promise<number> {
  const rows = await t.sql.query<{ n: number }>(
    `select count(*)::int as n from email_outbox where purpose = 'result_published' and recipient = $1`,
    [recipient],
  );
  return Number(rows[0]?.n ?? 0);
}

describe("resolveResultRecipients: linked faculty (Phase 2D, A12)", () => {
  beforeEach(seed);

  it("notifies the linked faculty (via the 0022 link) plus the student in the upload", async () => {
    const uploadId = await makeUploadWithRecord();
    // D3: the resolvers only ever see PUBLISHED records, so they are
    // checked after publish (publish itself notifies through them).
    await publishResultsImpl(ADMIN, uploadId, { db, tx });
    const recipients = await resolveResultRecipients(db, uploadId);
    const ids = recipients.map((r) => r.userId);
    assert.ok(ids.includes("stu-a"), "the student in the upload must be notified");
    assert.ok(ids.includes(FAC_LINKED), "the linked faculty must be notified");
    assert.ok(!ids.includes(FAC_OTHER), "faculty linked to a different offering must not be notified");
    assert.equal(new Set(ids).size, ids.length, "no recipient twice");
  });

  it("publishing notifies the linked faculty exactly once (in-app + outbox, deduped)", async () => {
    const uploadId = await makeUploadWithRecord();
    // Point the offering at the host profile as well, so the faculty
    // is reachable by TWO paths (pointer + link) — still exactly one
    // notification and one email.
    await t.pg.exec(
      `update course_offerings set faculty_profile_id = 'fp-linked' where id = 'o-134-a'`,
    );
    const res = await publishResultsImpl(ADMIN, uploadId, { db, tx });
    assert.equal(res.published, 1);
    assert.equal(await countNotifications(FAC_LINKED), 1);
    assert.equal(await countOutbox("linked@e2e-test.example"), 1);
    assert.equal(await countNotifications("stu-a"), 1);
    assert.equal(await countOutbox("a@e2e-test.example"), 1);
    assert.equal(await countNotifications(FAC_OTHER), 0);
    assert.equal(await countOutbox("other@e2e-test.example"), 0);
  });
});
