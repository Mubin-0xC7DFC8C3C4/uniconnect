/**
 * Routine-publish notifications to LINKED faculty (Phase 2C, A12).
 *
 * `resolveRoutineRecipients` already notifies faculty via the routine
 * entries' `faculty_profile_id` and via the offering's
 * `faculty_profile_id`. This file proves the THIRD path added in
 * Phase 2C: a faculty member linked to an offering through the 0022
 * `fac_section_courses.course_offering_id` link is notified even when
 * BOTH the entry and the offering carry no faculty pointer (e.g. the
 * offering pointer was never set, or the entry was matched before the
 * host profile existed). Proven against a throwaway PGlite with the
 * REAL publish implementation:
 * - linked-only faculty is notified (in-app + outbox) on publish;
 * - a faculty member reachable by two paths is notified exactly once
 *   (no duplicate notification, no duplicate email);
 * - a faculty member linked to a DIFFERENT offering is not notified;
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
  createRoutineUploadImpl,
  publishRoutineImpl,
  type RoutineStorage,
} from "./routine/admin.server.ts";
import { resolveRoutineRecipients } from "./notifications.server.ts";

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
    insert into academic_sessions(id, name, term, year, status) values ('as1','Autumn 2026','Autumn',2026,'active');
    insert into courses(id, code, title, short_form, credit) values
      ('c-ai','CSE-401','Artificial Intelligence','AI',3);
    insert into course_offerings(id, course_id, academic_session_id, batch_id, section_id, faculty_profile_id)
      values ('o-ai-a','c-ai','as1','b60','s60a',NULL),
             ('o-ai-b','c-ai','as1','b60','s60b',NULL);
    insert into enrollments(id, student_user_id, course_offering_id, batch_id, section_id, status)
      values ('e-a','stu-a','o-ai-a','b60','s60a','enrolled');
    insert into fac_faculty_profiles(id, user_id, designation, department, approval_status, created_at, updated_at)
      values ('ff-linked','${FAC_LINKED}','Lecturer','CSE','APPROVED',now(),now()),
             ('ff-other','${FAC_OTHER}','Lecturer','CSE','APPROVED',now(),now());
    -- 0022 links: linked faculty -> o-ai-a; other faculty -> o-ai-b.
    insert into fac_section_courses(id, faculty_profile_id, course_code, course_title, batch_ref, batch_label, section_ref, section_label, course_offering_id, max_assignment_marks, max_project_marks, max_others_marks, max_attendance_marks, active, created_by, created_at, updated_at)
      values ('sc-linked','ff-linked','CSE-421','Artificial Intelligence','b60','60','s60a','A','o-ai-a',10,15,5,10,true,'${ADMIN}',now(),now()),
             ('sc-other','ff-other','CSE-421','Artificial Intelligence','b60','60','s60b','B','o-ai-b',10,15,5,10,true,'${ADMIN}',now(),now());
  `);
}

function fakeStorage(): RoutineStorage {
  return {
    put: async () => undefined,
    get: async () => ({ body: new Uint8Array(Buffer.from("%PDF-1.4 fake")), contentType: "application/pdf" }),
  };
}

async function makeUpload(entrySql: string): Promise<string> {
  const { uploadId } = await createRoutineUploadImpl(
    ADMIN,
    { filename: "r.pdf", base64: Buffer.from("%PDF-1.4 fake").toString("base64") },
    { db, storage: fakeStorage() },
  );
  // The upload's session is set by extraction; this test bypasses it, so it links as1 directly.
  await t.pg.exec(`update routine_uploads set academic_session_id = 'as1' where id = '${uploadId}'`);
  await t.pg.exec(entrySql.replaceAll("UPLOAD", uploadId));
  return uploadId;
}

async function countNotifications(userId: string): Promise<number> {
  const rows = await t.sql.query<{ n: number }>(
    `select count(*)::int as n from notifications where user_id = $1 and type = 'routine_published'`,
    [userId],
  );
  return Number(rows[0]?.n ?? 0);
}

async function countOutbox(recipient: string): Promise<number> {
  const rows = await t.sql.query<{ n: number }>(
    `select count(*)::int as n from email_outbox where purpose = 'routine_published' and recipient = $1`,
    [recipient],
  );
  return Number(rows[0]?.n ?? 0);
}

describe("resolveRoutineRecipients: linked faculty (Phase 2C, A12)", () => {
  beforeEach(seed);

  it("notifies a faculty member linked only via fac_section_courses, even with no faculty pointer on entry or offering", async () => {
    const uploadId = await makeUpload(`
      insert into routine_entries(id, routine_upload_id, course_offering_id, day_of_week, start_time, end_time, room, batch_id, section_id, faculty_profile_id, course_short_form_raw, faculty_short_form_raw, match_status)
        values ('re-1','UPLOAD','o-ai-a',0,'09:00','10:30','503','b60','s60a',NULL,'AI',NULL,'matched');
    `);
    const recipients = await resolveRoutineRecipients(db, uploadId);
    const ids = recipients.map((r) => r.userId);
    assert.ok(ids.includes(FAC_LINKED), "linked faculty must be a recipient");
    assert.ok(!ids.includes(FAC_OTHER), "faculty linked to another offering must not be a recipient");
    assert.ok(ids.includes("stu-a"), "the enrolled student is still notified");

    const published = await publishRoutineImpl(ADMIN, uploadId, { db, tx });
    assert.equal(published.versionNo, 1);
    assert.equal(await countNotifications(FAC_LINKED), 1);
    assert.equal(await countOutbox("linked@e2e-test.example"), 1);
    assert.equal(await countNotifications(FAC_OTHER), 0);
    assert.equal(await countOutbox("other@e2e-test.example"), 0);
    await t.pg.close();
  });

  it("a faculty member reachable by two paths is notified exactly once", async () => {
    // The entry names the host profile AND the 0022 link points at
    // the same person: one in-app row, one outbox row — never two.
    const uploadId = await makeUpload(`
      insert into routine_entries(id, routine_upload_id, course_offering_id, day_of_week, start_time, end_time, room, batch_id, section_id, faculty_profile_id, course_short_form_raw, faculty_short_form_raw, match_status)
        values ('re-1','UPLOAD','o-ai-a',0,'09:00','10:30','503','b60','s60a','fp-linked','AI','LNK','matched');
    `);
    const recipients = await resolveRoutineRecipients(db, uploadId);
    assert.equal(
      recipients.filter((r) => r.userId === FAC_LINKED).length,
      1,
      "the resolver must dedupe the linked faculty member",
    );
    await publishRoutineImpl(ADMIN, uploadId, { db, tx });
    assert.equal(await countNotifications(FAC_LINKED), 1);
    assert.equal(await countOutbox("linked@e2e-test.example"), 1);
    await t.pg.close();
  });
});
