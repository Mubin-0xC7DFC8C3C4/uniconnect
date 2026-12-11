/**
 * Admin faculty-deletion-request review tests (Phase 2g, A8).
 *
 * Handler-level tests against the host PGLite DB (all migrations,
 * including 0028) with an injected transaction runner + fake storage.
 * No live DB, no production data, no push, no deploy.
 *
 * Covered: list/detail (platform admin only; non-admin 403 — the
 * moderator role was removed by migration 0034, so no moderator row
 * can be seeded at all; the CHECK refusal is asserted in
 * `moderator-removal.test.ts`); approve → ANONYMIZE (user row kept with placeholder email,
 * phones cleared, ID images deleted from storage + rows, sessions
 * revoked, OTP/re-registration/status tokens consumed, Google tokens
 * deleted) while EVERY listed record type is preserved verbatim — the
 * faculty member's teaching history AND an unrelated student's
 * enrollments / result records / CGPA / corrections; reject →
 * reactivated with the reason recorded; second decisions refused;
 * storage failure fails closed (request stays pending, user untouched).
 *
 * The precondition (a PENDING request + SUSPENDED profile) is seeded
 * directly — it is the state the faculty service leaves behind, proven
 * end-to-end in `src/lib/faculty/services/deletion.test.ts` and in the
 * harness (H-29+).
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createTestPglite } from "../test-pglite.ts";
import type { PGlite } from "@electric-sql/pglite";
import type { DbPort } from "./deletion-requests.server.ts";
import {
  decideDeletionRequestImpl,
  getDeletionRequestImpl,
  listDeletionRequestsImpl,
  AdminForbiddenError,
} from "./deletion-requests.server.ts";

interface FakeStorage {
  deleted: string[];
  failNext: boolean;
  delete(key: string): Promise<void>;
}

interface Harness {
  pg: PGlite;
  db: DbPort;
  transact: <T>(fn: (db: DbPort) => Promise<T>) => Promise<T>;
  storage: FakeStorage;
  adminId: string;
  studentUserId: string;
  facultyUserId: string;
  facultyProfileId: string;
  requestId: string;
}

async function makeHarness(): Promise<Harness> {
  const { pg } = await createTestPglite();
  const db: DbPort = {
    query: async (text, params = []) => (await pg.query(text, params)).rows as Record<string, unknown>[],
  };
  const transact = async <T>(fn: (txDb: DbPort) => Promise<T>): Promise<T> =>
    pg.transaction(async (tx) => {
      const txDb: DbPort = {
        query: async (text, params = []) => (await tx.query(text, params)).rows as Record<string, unknown>[],
      };
      return fn(txDb);
    });
  const storage: FakeStorage = {
    deleted: [],
    failNext: false,
    async delete(key: string): Promise<void> {
      if (this.failNext) {
        this.failNext = false;
        throw new Error("storage unavailable (test double)");
      }
      this.deleted.push(key);
    },
  };

  const adminId = randomUUID();
  const studentUserId = randomUUID();
  const facultyUserId = randomUUID();
  const facultyProfileId = randomUUID();
  const requestId = randomUUID();
  const now = new Date().toISOString();
  await pg.exec(
    `insert into departments(id,name,code) values('d1','CSE','CSE');
     insert into programs(id,department_id,name,code) values('p1','d1','BSc CSE','BSC-CSE');
     insert into batches(id,program_id,batch_no,name) values('b60','p1',60,'60th');
     insert into sections(id,batch_id,name) values('s60a','b60','A');
     insert into academic_sessions(id,name,term,year) values('as1','Autumn 2026','Autumn',2026);
     insert into semesters(id,academic_session_id,name) values('sem1','as1','1st Year 1st Semester');
     insert into courses(id,code,title,short_form,credit) values('c1','CSE-421','Artificial Intelligence','AI',3);
     insert into course_offerings(id,course_id,academic_session_id,batch_id,section_id)
       values('o1','c1','as1','b60','s60a');
     -- admin + plain student + faculty users (no moderator: the role was
     -- removed by migration 0034 and the CHECK forbids seeding one)
     insert into "user"(id,name,email,"emailVerified") values
       ('${adminId}','Test Admin','admin@e2e-test.example',true),
       ('${studentUserId}','Student One','student1@e2e-test.example',true),
       ('${facultyUserId}','Dr Deleteme','faculty@e2e-test.example',true);
     insert into admin_roles(user_id,role) values('${adminId}','platform_admin');
     insert into "account"(id,"accountId","providerId","userId",password,"createdAt","updatedAt")
       values('${randomUUID()}','${facultyUserId}','credential','${facultyUserId}','scrypt-hash-placeholder','${now}','${now}');
     -- faculty profile (SUSPENDED: the post-request state) + host profile
     insert into fac_faculty_profiles(id,user_id,designation,department,phone,approval_status,reviewed_by,reviewed_at,review_reason,created_at,updated_at)
       values('${facultyProfileId}','${facultyUserId}','Lecturer','CSE','+8801712000001','SUSPENDED','${facultyUserId}','${now}','Account deletion requested by faculty member','${now}','${now}');
     insert into faculty_profiles(id,user_id,designation,department_id,phone,short_form,approval_status,reviewed_by,reviewed_at,created_at,updated_at)
       values('${randomUUID()}','${facultyUserId}','Lecturer','d1','+8801712000001','DMT','SUSPENDED','${facultyUserId}','${now}','${now}','${now}');
     -- the PENDING deletion request
     insert into faculty_deletion_requests(id,user_id,faculty_profile_id,status,reason,requested_at,created_at,updated_at)
       values('${requestId}','${facultyUserId}','${facultyProfileId}','pending','Leaving the university','${now}','${now}','${now}');
     -- teaching history to preserve: section course + schedule + attendance + marks
     insert into fac_section_courses(id,faculty_profile_id,course_code,course_title,batch_ref,batch_label,section_ref,section_label,max_assignment_marks,max_project_marks,max_others_marks,max_attendance_marks,active,created_by,created_at,updated_at)
       values('sc1','${facultyProfileId}','CSE-421','Artificial Intelligence','b60','60 Batch','s60a','A',10,15,5,10,false,'${facultyUserId}','${now}','${now}');
     insert into fac_section_schedules(id,section_course_id,day_of_week,start_time,end_time,room)
       values('${randomUUID()}','sc1',0,'09:00','10:30','R-301');
     insert into fac_attendance_sessions(id,section_course_id,session_date,status,created_by,created_at,updated_at)
       values('asess1','sc1','2026-12-06','HELD','${facultyUserId}','${now}','${now}');
     insert into fac_attendance_records(id,session_id,student_ref,status)
       values('${randomUUID()}','asess1','${studentUserId}','PRESENT');
     insert into fac_marks_sheets(id,section_course_id,status,created_at,updated_at)
       values('ms1','sc1','DRAFT','${now}','${now}');
     insert into fac_marks_sheet_entries(id,marks_sheet_id,student_ref,student_number,student_name,assignment_marks,total_marks,updated_at)
       values('${randomUUID()}','ms1','${studentUserId}','222-115-068','Student One',8,8,'${now}');
     insert into routine_uploads(id,uploaded_by,original_filename,storage_key,academic_session_id,status)
       values('ru1','${adminId}','routine.pdf','routine-uploads/ru1/routine.pdf','as1','published');
     insert into routine_entries(id,routine_upload_id,day_of_week,start_time,end_time,room,batch_id,section_id,faculty_profile_id,match_status)
       values('${randomUUID()}','ru1',0,'09:00','10:30','R-301','b60','s60a',(select id from faculty_profiles where user_id='${facultyUserId}'),'matched');
     -- tokens / sessions / google / ID images to be consumed or deleted
     insert into "session"(id,"expiresAt",token,"updatedAt","userId")
       values('${randomUUID()}', now() + interval '7 days', '${randomUUID()}', '${now}', '${facultyUserId}');
     insert into otp_codes(id,user_id,identifier,channel,purpose,code_hash,code_salt,expires_at)
       values('${randomUUID()}','${facultyUserId}','faculty@e2e-test.example','email','activation','hash','salt',now() + interval '10 minutes'),
             ('${randomUUID()}','${facultyUserId}','faculty@e2e-test.example','email','reregistration','hash','salt',now() + interval '10 minutes');
     insert into reregistration_tokens(token_hash,user_id,identifier,expires_at)
       values('tokenhash1','${facultyUserId}','faculty@e2e-test.example',now() + interval '30 minutes');
     insert into fac_google_connections(id,user_id,google_email,encrypted_refresh_token,granted_scopes,status,created_at,updated_at)
       values('${randomUUID()}','${facultyUserId}','faculty@e2e-test.example','enc-refresh','openid email','CONNECTED','${now}','${now}');
     insert into fac_oauth_states(state_hash,user_id,expires_at,created_at)
       values('statehash1','${facultyUserId}',now() + interval '10 minutes','${now}');
     -- application record + ID images + audit + notifications to preserve / delete
     insert into verification_requests(id,user_id,status,submitted_at)
       values('vr-fac','${facultyUserId}','approved','${now}');
     insert into verification_status_tokens(token_hash,verification_request_id,expires_at)
       values('vstoken1','vr-fac',now() + interval '7 days');
     insert into id_documents(id,user_id,verification_request_id,side,storage_key,content_type,byte_size,sha256_hex,uploaded_at)
       values('${randomUUID()}','${facultyUserId}','vr-fac','front','id-documents/${facultyUserId}/vr-fac/front','image/jpeg',100,'${"a".repeat(64)}','${now}'),
             ('${randomUUID()}','${facultyUserId}','vr-fac','back','id-documents/${facultyUserId}/vr-fac/back','image/jpeg',100,'${"b".repeat(64)}','${now}');
     insert into audit_logs(actor_user_id,action,target_user_id,target_type,target_id,metadata)
       values('${facultyUserId}','FACULTY_REGISTERED','${facultyUserId}','faculty_profile','${facultyProfileId}','{}'),
              ('${adminId}','FACULTY_APPROVED','${facultyUserId}','faculty_profile','${facultyProfileId}','{}');
     insert into notifications(id,user_id,type,title,body,entity_type,entity_id)
       values('${randomUUID()}','${facultyUserId}','marks_submitted','Marks submitted','A marks sheet was submitted.','marks_sheet','ms1');
     insert into admin_reviews(verification_request_id,reviewer_id,decision,note)
       values('vr-fac','${adminId}','approved','Approved after ID check.');
     -- an UNRELATED student's academic history: must be untouched
     insert into student_profiles(user_id,full_name,phone,personal_email,student_id)
       values('${studentUserId}','Student One','01000000001','student1@e2e-test.example','222-115-068');
     insert into enrollments(id,student_user_id,course_offering_id,batch_id,section_id)
       values('e1','${studentUserId}','o1','b60','s60a');
     insert into result_uploads(id,uploaded_by,original_filename,storage_key,academic_session_id,semester_id,status)
       values('rupload1','${adminId}','result.pdf','result-uploads/rupload1/result.pdf','as1','sem1','published');
     insert into result_records(id,result_upload_id,student_user_id,student_id_raw,course_id,credit,letter_grade,grade_point,match_status,is_published)
       values('rr1','rupload1','${studentUserId}','222-115-068','c1',3,'A-',3.7,'matched',true);
     insert into cgpa_records(id,student_user_id,academic_session_id,semester_id,credits_attempted,credits_completed,gpa,cgpa)
       values('cg1','${studentUserId}','as1','sem1',3,3,3.7,3.7);
     insert into result_corrections(id,result_record_id,corrected_by,field,old_value,new_value,reason)
       values('${randomUUID()}','rr1','${adminId}','letter_grade','B+','A-','OCR repair');`,
  );
  return { pg, db, transact, storage, adminId, studentUserId, facultyUserId, facultyProfileId, requestId };
}

async function count(pg: PGlite, text: string, params: unknown[] = []): Promise<number> {
  const r = await pg.query<{ n: string }>(text, params);
  return Number(r.rows[0].n);
}

describe("admin deletion-request review (Phase 2g)", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });

  it("lists the pending request (admin only) and filters by status", async () => {
    const all = await listDeletionRequestsImpl(h.adminId, {}, { db: h.db });
    assert.equal(all.items.length, 1);
    assert.equal(all.items[0].id, h.requestId);
    assert.equal(all.items[0].requesterName, "Dr Deleteme");
    assert.equal(all.items[0].requesterEmail, "faculty@e2e-test.example");
    assert.equal(all.items[0].status, "pending");
    assert.equal(all.items[0].profileStatus, "SUSPENDED");
    assert.equal(all.items[0].isSuspended, true, "Q-012: the suspended status must be visible to the reviewing admin");
    const pending = await listDeletionRequestsImpl(h.adminId, { status: "pending" }, { db: h.db });
    assert.equal(pending.items.length, 1);
    const approved = await listDeletionRequestsImpl(h.adminId, { status: "approved" }, { db: h.db });
    assert.equal(approved.items.length, 0);
    await assert.rejects(
      listDeletionRequestsImpl(h.studentUserId, {}, { db: h.db }),
      (e: unknown) => e instanceof AdminForbiddenError,
      "a student listed deletion requests",
    );
  });

  it("shows preservation counts on the detail; 404 for an unknown id", async () => {
    const detail = await getDeletionRequestImpl(h.adminId, h.requestId, { db: h.db });
    assert.equal(detail.isSuspended, true, "Q-012: the detail must flag the suspended requester");
    assert.equal(detail.profileStatus, "SUSPENDED");
    assert.equal(detail.counts.attendanceRecords, 1);
    assert.equal(detail.counts.marksSheetEntries, 1);
    assert.equal(detail.counts.sectionCourses, 1);
    assert.equal(detail.counts.routineEntries, 1);
    assert.equal(detail.counts.verificationRequests, 1);
    assert.equal(detail.counts.auditLogs, 2);
    assert.equal(detail.counts.notifications, 1);
    assert.equal(detail.counts.idDocuments, 2);
    assert.equal(detail.counts.sessions, 1);
    assert.equal(detail.counts.otpCodes, 2);
    assert.equal(detail.counts.googleConnected, true);
    await assert.rejects(
      getDeletionRequestImpl(h.adminId, "no-such-request", { db: h.db }),
      /NOT_FOUND/,
    );
  });

  it("approve anonymizes the account and preserves ALL listed history verbatim", async () => {
    // Snapshot the academic content before the decision.
    const before = {
      attendance: await h.pg.query(`select student_ref, status from fac_attendance_records`),
      marks: await h.pg.query(`select student_ref, student_number, student_name, assignment_marks, total_marks from fac_marks_sheet_entries`),
      courses: await h.pg.query(`select course_code, course_title, batch_ref, section_ref from fac_section_courses`),
      enrollments: await h.pg.query(`select student_user_id, course_offering_id from enrollments`),
      results: await h.pg.query(`select student_user_id, student_id_raw, course_id, letter_grade, grade_point from result_records`),
      cgpa: await h.pg.query(`select student_user_id, credits_attempted, credits_completed, gpa, cgpa from cgpa_records`),
      corrections: await h.pg.query(`select result_record_id, field, old_value, new_value from result_corrections`),
      uploads: await h.pg.query(`select id, uploaded_by, original_filename, status from routine_uploads union all select id, uploaded_by, original_filename, status from result_uploads`),
      audits: await h.pg.query(`select actor_user_id, action, target_user_id from audit_logs order by created_at, action`),
      reviews: await h.pg.query(`select verification_request_id, reviewer_id, decision from admin_reviews`),
    };

    const res = await decideDeletionRequestImpl(h.adminId, h.requestId, "approve", "", {
      db: h.db,
      transact: h.transact,
      storage: h.storage,
    });
    assert.equal(res.status, "approved");
    assert.match(res.email, /^deleted\+[0-9a-f-]{36}@invalid\.local$/);
    assert.deepEqual(res.deleted, {
      idDocuments: 2,
      sessions: 1,
      otpCodes: 2,
      reregistrationTokens: 1,
      googleConnections: 1,
      oauthStates: 1,
    });
    assert.deepEqual(
      [...h.storage.deleted].sort(),
      [
        `id-documents/${h.facultyUserId}/vr-fac/back`,
        `id-documents/${h.facultyUserId}/vr-fac/front`,
      ].sort(),
      "ID-image bytes were not deleted from storage",
    );

    // The user row is KEPT (same id) with PII cleared.
    const user = await h.pg.query<{ id: string; name: string; email: string; emailVerified: boolean; image: string | null }>(
      `select * from "user" where id = $1`, [h.facultyUserId],
    );
    assert.equal(user.rows.length, 1, "the user row was deleted");
    assert.equal(user.rows[0].id, h.facultyUserId);
    assert.equal(user.rows[0].name, "Deleted User");
    assert.equal(user.rows[0].email, res.email);
    assert.equal(user.rows[0].emailVerified, false);
    assert.equal(user.rows[0].image, null);
    // Credential account row kept (sign-in is impossible under the
    // placeholder email); phones cleared on both profile rows.
    const account = await h.pg.query<{ n: string }>(`select count(*) as n from "account" where "userId" = $1`, [h.facultyUserId]);
    assert.equal(Number(account.rows[0].n), 1, "the credential account row was deleted");
    const fac = await h.pg.query<{ phone: string | null; approval_status: string }>(
      `select phone, approval_status from fac_faculty_profiles where id = $1`, [h.facultyProfileId],
    );
    assert.equal(fac.rows[0].phone, null);
    assert.equal(fac.rows[0].approval_status, "SUSPENDED");
    const host = await h.pg.query<{ phone: string | null; approval_status: string }>(
      `select phone, approval_status from faculty_profiles where user_id = $1`, [h.facultyUserId],
    );
    assert.equal(host.rows[0].phone, null);
    assert.equal(host.rows[0].approval_status, "SUSPENDED");

    // Tokens / sessions / google rows consumed.
    assert.equal(await count(h.pg, `select count(*) as n from id_documents where user_id = $1`, [h.facultyUserId]), 0);
    assert.equal(await count(h.pg, `select count(*) as n from "session" where "userId" = $1`, [h.facultyUserId]), 0);
    assert.equal(await count(h.pg, `select count(*) as n from otp_codes where user_id = $1`, [h.facultyUserId]), 0);
    assert.equal(await count(h.pg, `select count(*) as n from reregistration_tokens where user_id = $1`, [h.facultyUserId]), 0);
    assert.equal(await count(h.pg, `select count(*) as n from fac_google_connections where user_id = $1`, [h.facultyUserId]), 0);
    assert.equal(await count(h.pg, `select count(*) as n from fac_oauth_states where user_id = $1`, [h.facultyUserId]), 0);
    assert.equal(await count(h.pg, `select count(*) as n from verification_status_tokens where verification_request_id = 'vr-fac'`), 0);

    // Preserved VERBATIM: identical rows, identical academic content.
    const after = {
      attendance: await h.pg.query(`select student_ref, status from fac_attendance_records`),
      marks: await h.pg.query(`select student_ref, student_number, student_name, assignment_marks, total_marks from fac_marks_sheet_entries`),
      courses: await h.pg.query(`select course_code, course_title, batch_ref, section_ref from fac_section_courses`),
      enrollments: await h.pg.query(`select student_user_id, course_offering_id from enrollments`),
      results: await h.pg.query(`select student_user_id, student_id_raw, course_id, letter_grade, grade_point from result_records`),
      cgpa: await h.pg.query(`select student_user_id, credits_attempted, credits_completed, gpa, cgpa from cgpa_records`),
      corrections: await h.pg.query(`select result_record_id, field, old_value, new_value from result_corrections`),
      uploads: await h.pg.query(`select id, uploaded_by, original_filename, status from routine_uploads union all select id, uploaded_by, original_filename, status from result_uploads`),
      reviews: await h.pg.query(`select verification_request_id, reviewer_id, decision from admin_reviews`),
    };
    for (const key of ["attendance", "marks", "courses", "enrollments", "results", "cgpa", "corrections", "uploads", "reviews"] as const) {
      assert.deepEqual(after[key].rows, before[key].rows, `${key} changed by anonymization`);
    }
    // Audit rows preserved (the pre-existing two) + exactly two new
    // rows: `identity.reference_created` (Q-007 — the reference is
    // minted in the same transaction as the anonymization) and then
    // the decision row; the application record itself is untouched.
    const auditsAfter = await h.pg.query<{ actor_user_id: string | null; action: string; target_user_id: string | null }>(`select actor_user_id, action, target_user_id from audit_logs order by created_at, action`);
    assert.equal(auditsAfter.rows.length, before.audits.rows.length + 2);
    assert.deepEqual(auditsAfter.rows.slice(0, before.audits.rows.length), before.audits.rows);
    assert.equal(auditsAfter.rows[auditsAfter.rows.length - 2].action, "identity.reference_created");
    assert.equal(auditsAfter.rows[auditsAfter.rows.length - 1].action, "faculty.deletion_request.approved");
    const vr = await h.pg.query<{ status: string }>(`select status from verification_requests where id = 'vr-fac'`);
    assert.equal(vr.rows[0].status, "approved");
    const req = await h.pg.query<{ status: string; reviewed_by: string }>(
      `select status, reviewed_by from faculty_deletion_requests where id = $1`, [h.requestId],
    );
    assert.equal(req.rows[0].status, "approved");
    assert.equal(req.rows[0].reviewed_by, h.adminId);
  });

  it("approve fails closed when an ID-image byte delete fails — request stays pending, user untouched", async () => {
    h.storage.failNext = true;
    await assert.rejects(
      decideDeletionRequestImpl(h.adminId, h.requestId, "approve", "", {
        db: h.db,
        transact: h.transact,
        storage: h.storage,
      }),
      /storage unavailable/,
    );
    const req = await h.pg.query<{ status: string }>(
      `select status from faculty_deletion_requests where id = $1`, [h.requestId],
    );
    assert.equal(req.rows[0].status, "pending");
    const user = await h.pg.query<{ name: string; email: string }>(
      `select name, email from "user" where id = $1`, [h.facultyUserId],
    );
    assert.equal(user.rows[0].name, "Dr Deleteme");
    assert.equal(user.rows[0].email, "faculty@e2e-test.example");
    assert.equal(await count(h.pg, `select count(*) as n from id_documents where user_id = $1`, [h.facultyUserId]), 2);
  });

  it("reject reactivates the account and records the reason", async () => {
    const res = await decideDeletionRequestImpl(h.adminId, h.requestId, "reject", "Still teaching next term.", {
      db: h.db,
      transact: h.transact,
      storage: h.storage,
    });
    assert.equal(res.status, "rejected");
    assert.equal(res.email, "faculty@e2e-test.example");
    assert.deepEqual(res.deleted, {
      idDocuments: 0,
      sessions: 0,
      otpCodes: 0,
      reregistrationTokens: 0,
      googleConnections: 0,
      oauthStates: 0,
    });
    const fac = await h.pg.query<{ approval_status: string }>(
      `select approval_status from fac_faculty_profiles where id = $1`, [h.facultyProfileId],
    );
    assert.equal(fac.rows[0].approval_status, "APPROVED");
    const host = await h.pg.query<{ approval_status: string }>(
      `select approval_status from faculty_profiles where user_id = $1`, [h.facultyUserId],
    );
    assert.equal(host.rows[0].approval_status, "APPROVED");
    const course = await h.pg.query<{ active: boolean }>(
      `select active from fac_section_courses where id = 'sc1'`,
    );
    assert.equal(course.rows[0].active, true, "section course stayed inactive after rejection");
    const user = await h.pg.query<{ emailVerified: boolean; email: string }>(
      `select "emailVerified", email from "user" where id = $1`, [h.facultyUserId],
    );
    assert.equal(user.rows[0].emailVerified, true, "login was not restored");
    assert.equal(user.rows[0].email, "faculty@e2e-test.example");
    // Nothing was deleted by a rejection.
    assert.equal(await count(h.pg, `select count(*) as n from id_documents where user_id = $1`, [h.facultyUserId]), 2);
    assert.equal(h.storage.deleted.length, 0, "a rejection deleted storage bytes");
    const req = await h.pg.query<{ status: string; review_reason: string }>(
      `select status, review_reason from faculty_deletion_requests where id = $1`, [h.requestId],
    );
    assert.equal(req.rows[0].status, "rejected");
    assert.equal(req.rows[0].review_reason, "Still teaching next term.");
    const audit = await h.pg.query(
      `select action from audit_logs where action = 'faculty.deletion_request.rejected' and target_id = $1`,
      [h.requestId],
    );
    assert.equal(audit.rows.length, 1);
    // Q-012: after the explicit Admin rejection the requester is no
    // longer suspended, and the list reflects that.
    const listed = await listDeletionRequestsImpl(h.adminId, {}, { db: h.db });
    assert.equal(listed.items[0].isSuspended, false);
    assert.equal(listed.items[0].profileStatus, "APPROVED");
  });

  it("refuses reject without a reason, a second decision, an unknown id, and non-admin deciders", async () => {
    await assert.rejects(
      decideDeletionRequestImpl(h.adminId, h.requestId, "reject", "", {
        db: h.db, transact: h.transact, storage: h.storage,
      }),
      /REASON_REQUIRED/,
    );
    await assert.rejects(
      decideDeletionRequestImpl(h.adminId, h.requestId, "reject", "   ", {
        db: h.db, transact: h.transact, storage: h.storage,
      }),
      /REASON_REQUIRED/,
    );
    await assert.rejects(
      decideDeletionRequestImpl(h.studentUserId, h.requestId, "approve", "", {
        db: h.db, transact: h.transact, storage: h.storage,
      }),
      (e: unknown) => e instanceof AdminForbiddenError,
      "a student decided a deletion request",
    );
    await assert.rejects(
      decideDeletionRequestImpl(h.adminId, "no-such-request", "approve", "", {
        db: h.db, transact: h.transact, storage: h.storage,
      }),
      /NOT_FOUND/,
    );
    const ok = await decideDeletionRequestImpl(h.adminId, h.requestId, "reject", "Not now.", {
      db: h.db, transact: h.transact, storage: h.storage,
    });
    assert.equal(ok.status, "rejected");
    await assert.rejects(
      decideDeletionRequestImpl(h.adminId, h.requestId, "approve", "", {
        db: h.db, transact: h.transact, storage: h.storage,
      }),
      /ALREADY_DECIDED/,
      "a decided request was decided again",
    );
  });

  it("migration 0028: at most one PENDING request per user, decided requests never block a new one", async () => {
    await assert.rejects(
      h.pg.query(
        `insert into faculty_deletion_requests(id,user_id,faculty_profile_id,status,requested_at,created_at,updated_at)
         values($1,$2,$3,'pending',now(),now(),now())`,
        [randomUUID(), h.facultyUserId, h.facultyProfileId],
      ),
      /faculty_deletion_requests_one_pending_per_user/,
    );
    // Deciding the pending request frees the user for a later request.
    await decideDeletionRequestImpl(h.adminId, h.requestId, "reject", "Not now.", {
      db: h.db, transact: h.transact, storage: h.storage,
    });
    await h.pg.query(
      `insert into faculty_deletion_requests(id,user_id,faculty_profile_id,status,requested_at,created_at,updated_at)
       values($1,$2,$3,'pending',now(),now(),now())`,
      [randomUUID(), h.facultyUserId, h.facultyProfileId],
    );
    const rows = await h.pg.query<{ n: string }>(`select count(*) as n from faculty_deletion_requests where user_id = $1`, [h.facultyUserId]);
    assert.equal(Number(rows.rows[0].n), 2, "a new request after a rejection was blocked");
  });

  it("migration 0028 (L-13 fold): id defaults to gen_random_uuid() when omitted", async () => {
    // The faculty service always supplies an id; the default exists so
    // an ad-hoc/manual insert can never fail on a missing id.
    const inserted = await h.pg.query<{ id: string }>(
      `insert into faculty_deletion_requests(user_id,faculty_profile_id,status,requested_at,created_at,updated_at)
       values($1,$2,'rejected',now(),now(),now()) returning id`,
      [h.facultyUserId, h.facultyProfileId],
    );
    assert.equal(inserted.rows.length, 1);
    assert.match(
      inserted.rows[0].id,
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      "the default must be a UUID",
    );
  });
});
