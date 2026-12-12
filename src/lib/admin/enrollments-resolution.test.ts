/**
 * Phase 2F pending-enrollment resolution tests (D-10).
 *
 * `resolvePendingEnrollment` (reads the batch + section from the
 * student's latest application record and enrols via the standalone
 * writer) and `resolvePendingEnrollmentImpl` (admin-guarded + audited,
 * refuses rejected/suspended profiles).
 *
 * Real throwaway PGlite; synthetic data only. The approval
 * transaction's own enrollment CTE is pinned by source in
 * `review.server.test.ts` and proven end-to-end by harness H-26.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createTestPglite } from "../test-pglite.ts";
import type { PGlite } from "@electric-sql/pglite";
import type { DbPort } from "../registration/register.server.ts";
import {
  EnrollmentError,
  ensureSelfEnrollment,
  listPendingPlacementsImpl,
  resolvePendingEnrollment,
  resolvePendingEnrollmentImpl,
} from "./enrollments.server.ts";

async function seed(pg: PGlite): Promise<void> {
  await pg.exec(
    `insert into "user"(id, name, email, "emailVerified") values
      ('admin-1','Admin One','admin@e2e-test.example', true),
      ('stu-1','Student One','one@e2e-test.example', true),
      ('stu-2','Student Two','two@e2e-test.example', true),
      ('stu-3','Student Three','three@e2e-test.example', true),
      ('stu-4','Student Four','four@e2e-test.example', true),
      ('stu-5','Student Five','five@e2e-test.example', true),
      ('stu-6','Student Six','six@e2e-test.example', true),
      ('stu-7','Student Seven','seven@e2e-test.example', true);
     insert into admin_roles (user_id, role, university, granted_by)
       values ('admin-1','platform_admin', null, null);
     insert into student_profiles(user_id, full_name, phone, personal_email, student_id, status)
       values ('stu-1','Student One','01000000001','one@e2e-test.example','232-115-001','active'),
              ('stu-2','Student Two','01000000002','two@e2e-test.example','232-115-002','active'),
              ('stu-3','Student Three','01000000003','three@e2e-test.example','232-115-003','rejected'),
              ('stu-4','Student Four','01000000004','four@e2e-test.example','232-115-004','suspended'),
              ('stu-5','Student Five','01000000005','five@e2e-test.example','232-115-005','active'),
              ('stu-6','Student Six','01000000006','six@e2e-test.example','232-115-006','active'),
              ('stu-7','Student Seven','01000000007','seven@e2e-test.example','232-115-007','active');
     insert into departments(id, name, code) values ('d1','CSE','CSE');
     insert into programs(id, department_id, name, code) values ('p1','d1','BSc CSE','BSC-CSE');
     insert into batches(id, program_id, batch_no, name) values ('b60','p1',60,'60th'), ('b61','p1',61,'61st');
     insert into sections(id, batch_id, name) values ('s60a','b60','A'), ('s61a','b61','A');
     insert into academic_sessions(id, name, term, year, status)
       values ('as1','Autumn 2026','Autumn',2026,'active');
     insert into courses(id, code, title, short_form) values
       ('c-ai','CSE-421','Artificial Intelligence','AI'),
       ('c-dsp','CSE-134','Data Structures Lab','DSP');
     insert into course_offerings(id, course_id, academic_session_id, batch_id, section_id)
       values ('o-ai','c-ai','as1','b60','s60a'),
              ('o-dsp','c-dsp','as1','b60','s60a');
     -- stu-1: approved with a selection for 60/A (offerings exist).
     -- stu-2: approved with a selection for 61/A (no offerings yet).
     -- stu-3: rejected with a selection for 60/A.
     -- stu-4: suspended, no selection at all.
     -- stu-5: approved with a PENDING free-text selection CSE/60/A (Part 2).
     -- stu-6: approved with a PENDING free-text selection CSE/99/A (no such batch).
     -- stu-7: approved with a PENDING free-text selection Physics/60/A (no such department).
     insert into verification_requests(id, user_id, status, submitted_at, academic_selection) values
       ('req-1','stu-1','approved', now() - interval '2 days', '{"departmentId":"d1","batchId":"b60","sectionId":"s60a","departmentName":"CSE","batchNo":60,"batchName":"60th","sectionName":"A"}'::jsonb),
       ('req-2','stu-2','approved', now() - interval '2 days', '{"departmentId":"d1","batchId":"b61","sectionId":"s61a","departmentName":"CSE","batchNo":61,"batchName":"61st","sectionName":"A"}'::jsonb),
       ('req-3','stu-3','rejected', now() - interval '2 days', '{"departmentId":"d1","batchId":"b60","sectionId":"s60a","departmentName":"CSE","batchNo":60,"batchName":"60th","sectionName":"A"}'::jsonb),
       ('req-4','stu-4','approved', now() - interval '2 days', '{}'::jsonb),
       ('req-5','stu-5','approved', now() - interval '2 days', '{"departmentName":"CSE","batchNo":60,"sectionName":"A","pending":true}'::jsonb),
       ('req-6','stu-6','approved', now() - interval '2 days', '{"departmentName":"CSE","batchNo":99,"sectionName":"A","pending":true}'::jsonb),
       ('req-7','stu-7','approved', now() - interval '2 days', '{"departmentName":"Physics","batchNo":60,"sectionName":"A","pending":true}'::jsonb)`,
  );
}

describe("resolvePendingEnrollment", () => {
  let pg: PGlite;
  let db: DbPort;
  beforeEach(async () => {
    ({ pg } = await createTestPglite());
    await seed(pg);
    db = {
      query: async (text, params = []) => (await pg.query(text, params)).rows as Record<string, unknown>[],
    };
  });

  it("resolves from the stored selection: one enrollment per ACTIVE-session offering", async () => {
    const result = await resolvePendingEnrollment(db, { studentUserId: "stu-1" });
    assert.equal(result.batchId, "b60");
    assert.equal(result.sectionId, "s60a");
    assert.deepEqual(result.createdOfferingIds.sort(), ["o-ai", "o-dsp"]);
    assert.deepEqual(result.alreadyEnrolledOfferingIds, []);
    assert.equal(result.enrollmentPending, false);
    const rows = await pg.query<{ course_offering_id: string }>(
      `select course_offering_id from enrollments where student_user_id = 'stu-1' order by course_offering_id`,
    );
    assert.deepEqual(
      rows.rows.map((r) => r.course_offering_id),
      ["o-ai", "o-dsp"],
    );
  });

  it("is idempotent: a second resolution reports already-enrolled, creates nothing", async () => {
    await resolvePendingEnrollment(db, { studentUserId: "stu-1" });
    const again = await resolvePendingEnrollment(db, { studentUserId: "stu-1" });
    assert.deepEqual(again.createdOfferingIds, []);
    assert.deepEqual(again.alreadyEnrolledOfferingIds.sort(), ["o-ai", "o-dsp"]);
    assert.equal(again.enrollmentPending, false);
    const rows = await pg.query<{ n: number }>(
      `select count(*)::int as n from enrollments where student_user_id = 'stu-1'`,
    );
    assert.equal(rows.rows[0].n, 2);
  });

  it("invents nothing when the batch+section has no offerings: pending stays true", async () => {
    const result = await resolvePendingEnrollment(db, { studentUserId: "stu-2" });
    assert.equal(result.batchId, "b61");
    assert.deepEqual(result.createdOfferingIds, []);
    assert.equal(result.enrollmentPending, true);
    const rows = await pg.query<{ n: number }>(`select count(*)::int as n from enrollments`);
    assert.equal(rows.rows[0].n, 0);
  });

  it("resolves the same student once the offering is created (pending -> enrolled)", async () => {
    const before = await resolvePendingEnrollment(db, { studentUserId: "stu-2" });
    assert.equal(before.enrollmentPending, true);
    await pg.exec(
      `insert into course_offerings(id, course_id, academic_session_id, batch_id, section_id)
       values ('o-61ai','c-ai','as1','b61','s61a')`,
    );
    const after = await resolvePendingEnrollment(db, { studentUserId: "stu-2" });
    assert.deepEqual(after.createdOfferingIds, ["o-61ai"]);
    assert.equal(after.enrollmentPending, false);
  });

  it("404 when the student has no batch and section on file", async () => {
    await assert.rejects(
      () => resolvePendingEnrollment(db, { studentUserId: "stu-4" }),
      (err: unknown) => {
        assert.ok(err instanceof EnrollmentError);
        assert.equal((err as EnrollmentError).code, "NO_SELECTION");
        assert.equal((err as EnrollmentError).status, 404);
        return true;
      },
    );
  });

  it("404 for an unknown student", async () => {
    await assert.rejects(
      () => resolvePendingEnrollment(db, { studentUserId: "stu-nope" }),
      /student not found/i,
    );
  });

  // ── Part 2: pending free-text selections ──────────────────────────

  it("resolves a pending free-text selection (CSE/60/A) and persists the resolved shape", async () => {
    const result = await resolvePendingEnrollment(db, { studentUserId: "stu-5" });
    assert.equal(result.batchId, "b60");
    assert.equal(result.sectionId, "s60a");
    assert.deepEqual(result.createdOfferingIds.sort(), ["o-ai", "o-dsp"]);
    assert.equal(result.enrollmentPending, false);
    // The application record now carries the resolved shape — a
    // second resolution is a plain id-selection read.
    const row = await pg.query<{ academic_selection: Record<string, unknown> }>(
      `select academic_selection from verification_requests where id = 'req-5'`,
    );
    assert.equal(row.rows[0].academic_selection.departmentId, "d1");
    assert.equal(row.rows[0].academic_selection.batchId, "b60");
    assert.equal(row.rows[0].academic_selection.sectionId, "s60a");
    assert.equal(row.rows[0].academic_selection.pending, undefined);
    const again = await resolvePendingEnrollment(db, { studentUserId: "stu-5" });
    assert.deepEqual(again.createdOfferingIds, []);
    assert.deepEqual(again.alreadyEnrolledOfferingIds.sort(), ["o-ai", "o-dsp"]);
  });

  it("409 UNRESOLVED_SELECTION naming the batch, when no such batch is set up", async () => {
    await assert.rejects(
      () => resolvePendingEnrollment(db, { studentUserId: "stu-6" }),
      (err: unknown) => {
        assert.ok(err instanceof EnrollmentError);
        assert.equal((err as EnrollmentError).code, "UNRESOLVED_SELECTION");
        assert.equal((err as EnrollmentError).status, 409);
        assert.match((err as Error).message, /No batch 99 is set up for CSE/);
        return true;
      },
    );
    const rows = await pg.query<{ n: number }>(
      `select count(*)::int as n from enrollments where student_user_id = 'stu-6'`,
    );
    assert.equal(rows.rows[0].n, 0);
    // The pending shape is untouched — the admin configures batch 99
    // (or corrects the application) and tries again.
    const row = await pg.query<{ academic_selection: Record<string, unknown> }>(
      `select academic_selection from verification_requests where id = 'req-6'`,
    );
    assert.equal(row.rows[0].academic_selection.pending, true);
  });

  it("409 UNRESOLVED_SELECTION naming the department, when no such department is set up", async () => {
    await assert.rejects(
      () => resolvePendingEnrollment(db, { studentUserId: "stu-7" }),
      (err: unknown) => {
        assert.ok(err instanceof EnrollmentError);
        assert.equal((err as EnrollmentError).code, "UNRESOLVED_SELECTION");
        assert.match((err as Error).message, /No department "Physics"/);
        return true;
      },
    );
  });

  it("resolves the same student once the missing batch is created (pending -> enrolled)", async () => {
    await assert.rejects(() => resolvePendingEnrollment(db, { studentUserId: "stu-6" }), /No batch 99/);
    await pg.exec(
      `insert into batches(id,program_id,batch_no,name) values('b99','p1',99,'99th');
       insert into sections(id,batch_id,name) values('s99a','b99','A');
       insert into course_offerings(id, course_id, academic_session_id, batch_id, section_id)
         values ('o-99ai','c-ai','as1','b99','s99a')`,
    );
    const after = await resolvePendingEnrollment(db, { studentUserId: "stu-6" });
    assert.deepEqual(after.createdOfferingIds, ["o-99ai"]);
    assert.equal(after.enrollmentPending, false);
  });
});

describe("resolvePendingEnrollmentImpl (admin-guarded + audited)", () => {
  let pg: PGlite;
  let db: DbPort;
  beforeEach(async () => {
    ({ pg } = await createTestPglite());
    await seed(pg);
    db = {
      query: async (text, params = []) => (await pg.query(text, params)).rows as Record<string, unknown>[],
    };
  });

  it("creates the enrollments and writes one enrollment.resolved audit row", async () => {
    const result = await resolvePendingEnrollmentImpl(
      { studentUserId: "stu-1" },
      "admin-1",
      { db },
    );
    assert.deepEqual(result.createdOfferingIds.sort(), ["o-ai", "o-dsp"]);
    const audit = await pg.query<{ action: string; actor_user_id: string }>(
      `select action, actor_user_id from audit_logs where target_user_id = 'stu-1' order by created_at desc limit 1`,
    );
    assert.equal(audit.rows.length, 1);
    assert.equal(audit.rows[0].action, "enrollment.resolved");
    assert.equal(audit.rows[0].actor_user_id, "admin-1");
  });

  it("audits even a resolution that creates nothing (still pending)", async () => {
    const result = await resolvePendingEnrollmentImpl(
      { studentUserId: "stu-2" },
      "admin-1",
      { db },
    );
    assert.equal(result.enrollmentPending, true);
    const audit = await pg.query<{ n: number }>(
      `select count(*)::int as n from audit_logs where action = 'enrollment.resolved' and target_user_id = 'stu-2'`,
    );
    assert.equal(audit.rows[0].n, 1);
  });

  it("403 for a non-admin caller", async () => {
    await assert.rejects(
      () => resolvePendingEnrollmentImpl({ studentUserId: "stu-1" }, "stu-2", { db }),
      (err: unknown) => {
        assert.ok(err instanceof EnrollmentError);
        assert.equal((err as EnrollmentError).status, 403);
        return true;
      },
    );
    const rows = await pg.query<{ n: number }>(`select count(*)::int as n from enrollments`);
    assert.equal(rows.rows[0].n, 0);
  });

  it("409 for a rejected student: the lifecycle is untouched by resolution", async () => {
    await assert.rejects(
      () => resolvePendingEnrollmentImpl({ studentUserId: "stu-3" }, "admin-1", { db }),
      (err: unknown) => {
        assert.ok(err instanceof EnrollmentError);
        assert.equal((err as EnrollmentError).code, "NOT_RESOLVABLE");
        assert.equal((err as EnrollmentError).status, 409);
        return true;
      },
    );
    const rows = await pg.query<{ n: number }>(
      `select count(*)::int as n from enrollments where student_user_id = 'stu-3'`,
    );
    assert.equal(rows.rows[0].n, 0);
  });

  it("409 for a suspended student: enrollments untouched", async () => {
    await assert.rejects(
      () => resolvePendingEnrollmentImpl({ studentUserId: "stu-4" }, "admin-1", { db }),
      (err: unknown) => {
        assert.ok(err instanceof EnrollmentError);
        assert.equal((err as EnrollmentError).code, "NOT_RESOLVABLE");
        return true;
      },
    );
  });
});

describe("listPendingPlacementsImpl — pending-placement queue", () => {
  let pg: PGlite;
  let db: DbPort;
  beforeEach(async () => {
    ({ pg } = await createTestPglite());
    await seed(pg);
    db = {
      query: async (text, params = []) => (await pg.query(text, params)).rows as Record<string, unknown>[],
    };
  });

  it("lists unplaced students with the derived reason; rejected/suspended/placed never appear", async () => {
    const res = await listPendingPlacementsImpl("admin-1", {}, { db });
    // stu-1/stu-2 (resolved selections) + stu-5/stu-6/stu-7 (pending
    // free-text selections, resolvable or not — all visible).
    assert.equal(res.total, 5);
    const byId = new Map(res.items.map((i) => [i.studentUserId, i]));
    const s1 = byId.get("stu-1")!;
    assert.equal(s1.reason, "unresolved");
    assert.equal(s1.activeOfferingCount, 2);
    assert.equal(s1.batchName, "60th");
    assert.equal(s1.sectionName, "A");
    assert.equal(s1.departmentName, "CSE");
    const s2 = byId.get("stu-2")!;
    assert.equal(s2.reason, "no_offerings");
    assert.equal(s2.activeOfferingCount, 0);
    assert.equal(byId.has("stu-3"), false, "a rejected student never appears");
    assert.equal(byId.has("stu-4"), false, "a suspended student without a selection never appears");
    // Pending free-text shape: stu-5 matches the seeded rows and is
    // resolvable now; stu-6/stu-7 match nothing yet but are visible.
    const s5 = byId.get("stu-5")!;
    assert.equal(s5.selectionKind, "pending");
    assert.equal(s5.selectionResolvable, true);
    assert.equal(s5.batchId, "b60");
    assert.equal(s5.sectionId, "s60a");
    assert.equal(s5.reason, "unresolved");
    assert.deepEqual(s5.pendingSelection, {
      departmentName: "CSE",
      batchNo: 60,
      sectionName: "A",
    });
    const s6 = byId.get("stu-6")!;
    assert.equal(s6.selectionKind, "pending");
    assert.equal(s6.selectionResolvable, false, "batch 99 is not set up — visible, not absent");
    assert.equal(s6.batchId, null);
    assert.equal(s6.batchName, "Batch 99");
    assert.equal(s6.departmentName, "CSE");
    assert.equal(s6.reason, "no_offerings");
    const s7 = byId.get("stu-7")!;
    assert.equal(s7.selectionResolvable, false);
    assert.equal(s7.departmentName, "Physics");
    // Oldest application first.
    assert.equal(res.items[0].studentUserId, "stu-1");
  });

  it("reason filter narrows the queue", async () => {
    const noOfferings = await listPendingPlacementsImpl("admin-1", { reason: "no_offerings" }, { db });
    assert.equal(noOfferings.total, 3);
    assert.deepEqual(
      noOfferings.items.map((i) => i.studentUserId),
      ["stu-2", "stu-6", "stu-7"],
    );
    const unresolved = await listPendingPlacementsImpl("admin-1", { reason: "unresolved" }, { db });
    assert.equal(unresolved.total, 2);
    assert.deepEqual(
      unresolved.items.map((i) => i.studentUserId),
      ["stu-1", "stu-5"],
    );
    const noSession = await listPendingPlacementsImpl("admin-1", { reason: "no_active_session" }, { db });
    assert.equal(noSession.total, 0);
    await assert.rejects(
      () => listPendingPlacementsImpl("admin-1", { reason: "bogus" as never }, { db }),
      (err: unknown) => {
        assert.ok(err instanceof EnrollmentError);
        assert.equal((err as EnrollmentError).code, "INVALID_INPUT");
        assert.equal((err as EnrollmentError).status, 400);
        return true;
      },
    );
  });

  it("no active session: every unplaced student reports no_active_session", async () => {
    await pg.exec(`update academic_sessions set status = 'closed' where id = 'as1'`);
    const res = await listPendingPlacementsImpl("admin-1", {}, { db });
    assert.equal(res.total, 5);
    assert.ok(res.items.every((i) => i.reason === "no_active_session"));
    assert.ok(res.items.every((i) => i.activeOfferingCount === 0));
  });

  it("a resolved student leaves the queue", async () => {
    await resolvePendingEnrollment(db, { studentUserId: "stu-1" });
    const res = await listPendingPlacementsImpl("admin-1", {}, { db });
    assert.equal(res.total, 4);
    assert.equal(res.items[0].studentUserId, "stu-2");
  });

  it("a student with only a stale (closed-session) enrollment is still pending", async () => {
    await pg.exec(
      `insert into academic_sessions(id, name, term, year, status) values ('as0','Spring 2026','Spring',2026,'closed');
       insert into course_offerings(id, course_id, academic_session_id, batch_id, section_id)
         values ('o-old','c-ai','as0','b60','s60a');
       insert into enrollments(id, student_user_id, course_offering_id, batch_id, section_id)
         values ('e-old','stu-1','o-old','b60','s60a')`,
    );
    const res = await listPendingPlacementsImpl("admin-1", {}, { db });
    assert.equal(res.total, 5, "a stale closed-session enrollment is not placement");
    assert.equal(res.items.find((i) => i.studentUserId === "stu-1")?.reason, "unresolved");
  });

  it("403 for a non-admin caller", async () => {
    await assert.rejects(
      () => listPendingPlacementsImpl("stu-2", {}, { db }),
      (err: unknown) => {
        assert.ok(err instanceof EnrollmentError);
        assert.equal((err as EnrollmentError).status, 403);
        return true;
      },
    );
  });
});

describe("ensureSelfEnrollment — auto-resolve from the on-file selection", () => {
  let pg: PGlite;
  let db: DbPort;
  beforeEach(async () => {
    ({ pg } = await createTestPglite());
    await seed(pg);
    db = {
      query: async (text, params = []) => (await pg.query(text, params)).rows as Record<string, unknown>[],
    };
  });

  it("enrols an active student from their pending selection and audits once", async () => {
    const result = await ensureSelfEnrollment(db, "stu-5");
    assert.equal(result.status, "resolved");
    assert.deepEqual(result.createdOfferingIds.sort(), ["o-ai", "o-dsp"]);
    const audit = await pg.query<{ n: number }>(
      `select count(*)::int as n from audit_logs where action = 'enrollment.auto_resolved' and target_user_id = 'stu-5'`,
    );
    assert.equal(audit.rows[0].n, 1);
    // Second load: already enrolled — skipped, no second audit row.
    const again = await ensureSelfEnrollment(db, "stu-5");
    assert.equal(again.status, "already_enrolled");
    const audit2 = await pg.query<{ n: number }>(
      `select count(*)::int as n from audit_logs where action = 'enrollment.auto_resolved' and target_user_id = 'stu-5'`,
    );
    assert.equal(audit2.rows[0].n, 1);
  });

  it("swallows an unresolved pending selection (no throw, no audit, no enrollment)", async () => {
    const result = await ensureSelfEnrollment(db, "stu-6");
    assert.equal(result.status, "skipped");
    const rows = await pg.query<{ n: number }>(
      `select count(*)::int as n from enrollments where student_user_id = 'stu-6'`,
    );
    assert.equal(rows.rows[0].n, 0);
    const audit = await pg.query<{ n: number }>(
      `select count(*)::int as n from audit_logs where action = 'enrollment.auto_resolved'`,
    );
    assert.equal(audit.rows[0].n, 0);
  });

  it("never enrols rejected or suspended profiles", async () => {
    assert.equal((await ensureSelfEnrollment(db, "stu-3")).status, "skipped");
    assert.equal((await ensureSelfEnrollment(db, "stu-4")).status, "skipped");
    const rows = await pg.query<{ n: number }>(`select count(*)::int as n from enrollments`);
    assert.equal(rows.rows[0].n, 0);
  });

  it("reports pending (selection on file, no offerings yet) without auditing", async () => {
    const result = await ensureSelfEnrollment(db, "stu-2");
    assert.equal(result.status, "pending");
    assert.deepEqual(result.createdOfferingIds, []);
    const audit = await pg.query<{ n: number }>(
      `select count(*)::int as n from audit_logs where action = 'enrollment.auto_resolved'`,
    );
    assert.equal(audit.rows[0].n, 0);
  });

  it("enrols into the DRAFT session carrying the current routine, not the active one", async () => {
    // Seeded routine session: draft (routine published, result not
    // yet), with its own offerings for 60/A; the active session also
    // has offerings. The routine session wins.
    await pg.exec(
      `insert into academic_sessions(id, name, term, year, status)
         values ('as-draft','Spring 2027','Spring',2027,'draft');
       insert into course_offerings(id, course_id, academic_session_id, batch_id, section_id)
         values ('o-draft-ai','c-ai','as-draft','b60','s60a');
       insert into routine_uploads(id, uploaded_by, original_filename, storage_key, academic_session_id, status)
         values ('u1','admin-1','routine.pdf','k1','as-draft','published');
       insert into routine_versions(id, academic_session_id, routine_upload_id, version_no, published_by, is_current)
         values ('rv1','as-draft','u1',1,'admin-1',true);
       insert into routine_entries(id, routine_upload_id, course_offering_id, day_of_week, start_time, end_time, batch_id, section_id, match_status, routine_version_id)
         values ('re1','u1','o-draft-ai',0,'09:00','10:30','b60','s60a','matched','rv1')`,
    );
    const result = await ensureSelfEnrollment(db, "stu-1");
    assert.equal(result.status, "resolved");
    assert.deepEqual(result.createdOfferingIds, ["o-draft-ai"]);
    assert.equal(result.sessionId, "as-draft");
    assert.equal(result.sessionStatus, "draft");
    // Placed in the draft routine session: leaves the pending queue.
    const queue = await listPendingPlacementsImpl("admin-1", {}, { db });
    assert.equal(queue.items.some((i) => i.studentUserId === "stu-1"), false);
  });

  it("falls back to the latest non-closed session with offerings when no routine is published", async () => {
    await pg.exec(
      `update academic_sessions set status = 'draft' where id = 'as1'`,
    );
    const result = await ensureSelfEnrollment(db, "stu-1");
    assert.equal(result.status, "resolved");
    assert.deepEqual(result.createdOfferingIds.sort(), ["o-ai", "o-dsp"]);
    assert.equal(result.sessionStatus, "draft");
  });
});
