/**
 * Existing-student academic-information completion tests (Phase 2F,
 * D-9 + final update §5).
 *
 * `getAcademicCompletionStatusImpl` (needsCompletion only for an
 * ACTIVE student with zero enrollments) and
 * `submitAcademicCompletionImpl` (validates the selection against
 * the academic core, stores it on the latest application record,
 * creates the enrollment when offerings exist — nothing invented
 * when none do — audited). Pending / rejected / suspended students
 * keep their lifecycle untouched (403, nothing written).
 *
 * Real throwaway PGlite; synthetic data only. The production
 * transaction wrapper (`withTransaction`) is replaced by an injected
 * runner over the test database — same call shape, same statements.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createTestPglite } from "../test-pglite.ts";
import type { PGlite } from "@electric-sql/pglite";
import type { DbPort } from "./register.server.ts";
import {
  getAcademicCompletionStatusImpl,
  submitAcademicCompletionImpl,
} from "./academic-completion.server.ts";
import { StudentNotActiveError, StudentSuspendedError } from "./student-status.server.ts";

async function seed(pg: PGlite): Promise<void> {
  await pg.exec(
    `insert into "user"(id, name, email, "emailVerified") values
      ('stu-1','Student One','one@e2e-test.example', true),
      ('stu-2','Student Two','two@e2e-test.example', true),
      ('stu-3','Student Three','three@e2e-test.example', true),
      ('stu-4','Student Four','four@e2e-test.example', true),
      ('stu-5','Student Five','five@e2e-test.example', true),
      ('stu-6','Student Six','six@e2e-test.example', true),
      ('stu-7','Student Seven','seven@e2e-test.example', true);
     insert into student_profiles(user_id, full_name, phone, personal_email, student_id, status)
       values ('stu-1','Student One','01000000001','one@e2e-test.example','232-115-001','active'),
              ('stu-2','Student Two','01000000002','two@e2e-test.example','232-115-002','active'),
              ('stu-3','Student Three','01000000003','three@e2e-test.example','232-115-003','suspended'),
              ('stu-4','Student Four','01000000004','four@e2e-test.example','232-115-004','rejected'),
              ('stu-5','Student Five','01000000005','five@e2e-test.example','232-115-005','pending_review'),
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
     -- stu-1: pre-0027 approval — no selection on file, no enrollment.
     -- stu-2: already completed (selection + enrollments).
     insert into verification_requests(id, user_id, status, submitted_at, academic_selection) values
       ('req-1','stu-1','approved', now() - interval '2 days', '{}'::jsonb),
       ('req-2','stu-2','approved', now() - interval '2 days', '{"departmentId":"d1","batchId":"b60","sectionId":"s60a","departmentName":"CSE","batchNo":60,"batchName":"60th","sectionName":"A"}'::jsonb),
       ('req-3','stu-3','approved', now() - interval '2 days', '{}'::jsonb),
       ('req-4','stu-4','rejected', now() - interval '2 days', '{}'::jsonb),
       ('req-5','stu-5','pending_review', now() - interval '2 days', '{}'::jsonb),
       ('req-6','stu-6','approved', now() - interval '2 days', '{"departmentName":"CSE","batchNo":60,"sectionName":"A","pending":true}'::jsonb),
       ('req-7','stu-7','approved', now() - interval '2 days', '{"departmentName":"CSE","batchNo":99,"sectionName":"A","pending":true}'::jsonb);
     insert into enrollments(id, student_user_id, course_offering_id, batch_id, section_id, status)
       values ('e-1','stu-2','o-ai','b60','s60a','enrolled'),
              ('e-2','stu-2','o-dsp','b60','s60a','enrolled')`,
  );
}

describe("getAcademicCompletionStatusImpl", () => {
  let pg: PGlite;
  let db: DbPort;
  beforeEach(async () => {
    ({ pg } = await createTestPglite());
    await seed(pg);
    db = {
      query: async (text, params = []) => (await pg.query(text, params)).rows as Record<string, unknown>[],
    };
  });

  it("an active student with no enrollment needs completion (no selection on file)", async () => {
    const status = await getAcademicCompletionStatusImpl("stu-1", { db });
    assert.equal(status.needsCompletion, true);
    assert.equal(status.enrollmentCount, 0);
    assert.equal(status.academicSelection, null);
  });

  it("an active student with enrollments does not need completion", async () => {
    const status = await getAcademicCompletionStatusImpl("stu-2", { db });
    assert.equal(status.needsCompletion, false);
    assert.equal(status.enrollmentCount, 2);
    assert.equal(status.academicSelection?.batchId, "b60");
    assert.equal(status.academicSelection?.sectionId, "s60a");
  });

  it("a suspended student gets 403 (ACCOUNT_SUSPENDED)", async () => {
    await assert.rejects(
      () => getAcademicCompletionStatusImpl("stu-3", { db }),
      (err: unknown) => {
        assert.ok(err instanceof StudentSuspendedError);
        assert.equal((err as StudentSuspendedError).code, "ACCOUNT_SUSPENDED");
        return true;
      },
    );
  });

  it("auto-enrols from the pending selection on file — no prompt needed after seeding", async () => {
    const status = await getAcademicCompletionStatusImpl("stu-6", { db });
    assert.equal(status.needsCompletion, false);
    assert.equal(status.enrollmentCount, 2);
    assert.equal(status.academicSelection?.batchId, "b60");
    assert.equal(status.pendingSelection, null, "resolved selection replaces the pending shape");
    const audit = await pg.query<{ n: number }>(
      `select count(*)::int as n from audit_logs where action = 'enrollment.auto_resolved' and target_user_id = 'stu-6'`,
    );
    assert.equal(audit.rows[0].n, 1);
  });

  it("returns the pending selection when it cannot resolve yet (prompt prefills/names it)", async () => {
    const status = await getAcademicCompletionStatusImpl("stu-7", { db });
    assert.equal(status.needsCompletion, true);
    assert.equal(status.enrollmentCount, 0);
    assert.equal(status.academicSelection, null);
    assert.deepEqual(status.pendingSelection, {
      departmentName: "CSE",
      batchNo: 99,
      sectionName: "A",
    });
  });

  it("a pending student gets 403 (ACCOUNT_NOT_ACTIVE)", async () => {
    await assert.rejects(
      () => getAcademicCompletionStatusImpl("stu-5", { db }),
      (err: unknown) => {
        assert.ok(err instanceof StudentNotActiveError);
        return true;
      },
    );
  });
});

describe("submitAcademicCompletionImpl", () => {
  let pg: PGlite;
  let db: DbPort;
  /** Injected runner: runs the body on the test DB (mirrors withTransaction's call shape). */
  function tx<T>(fn: (db: DbPort) => Promise<T>): Promise<T> {
    return fn(db);
  }
  beforeEach(async () => {
    ({ pg } = await createTestPglite());
    await seed(pg);
    db = {
      query: async (text, params = []) => (await pg.query(text, params)).rows as Record<string, unknown>[],
    };
  });

  it("stores the selection and creates one enrollment per ACTIVE-session offering", async () => {
    const result = await submitAcademicCompletionImpl(
      "stu-1",
      { departmentId: "d1", batchId: "b60", sectionId: "s60a" },
      { db, tx },
    );
    assert.deepEqual(result.createdOfferingIds.sort(), ["o-ai", "o-dsp"]);
    assert.equal(result.enrollmentPending, false);
    assert.equal(result.academicSelection.batchName, "60th");
    assert.equal(result.academicSelection.sectionName, "A");
    const req = await pg.query<{ academic_selection: Record<string, unknown> }>(
      `select academic_selection from verification_requests where id = 'req-1'`,
    );
    assert.equal(req.rows[0].academic_selection.batchId, "b60");
    assert.equal(req.rows[0].academic_selection.sectionId, "s60a");
    const enrollments = await pg.query<{ n: number }>(
      `select count(*)::int as n from enrollments where student_user_id = 'stu-1'`,
    );
    assert.equal(enrollments.rows[0].n, 2);
    const audit = await pg.query<{ action: string }>(
      `select action from audit_logs where target_user_id = 'stu-1'`,
    );
    assert.equal(audit.rows.length, 1);
    assert.equal(audit.rows[0].action, "academic_information.completed");
    // The prompt goes away once the enrollment exists.
    const status = await getAcademicCompletionStatusImpl("stu-1", { db });
    assert.equal(status.needsCompletion, false);
  });

  it("stores the selection and stays pending when no offering exists yet — nothing invented", async () => {
    const result = await submitAcademicCompletionImpl(
      "stu-1",
      { departmentId: "d1", batchId: "b61", sectionId: "s61a" },
      { db, tx },
    );
    assert.deepEqual(result.createdOfferingIds, []);
    assert.equal(result.enrollmentPending, true);
    const req = await pg.query<{ academic_selection: Record<string, unknown> }>(
      `select academic_selection from verification_requests where id = 'req-1'`,
    );
    assert.equal(req.rows[0].academic_selection.batchId, "b61");
    const enrollments = await pg.query<{ n: number }>(
      `select count(*)::int as n from enrollments where student_user_id = 'stu-1'`,
    );
    assert.equal(enrollments.rows[0].n, 0);
    const status = await getAcademicCompletionStatusImpl("stu-1", { db });
    assert.equal(status.needsCompletion, true);
  });

  it("a pending submission can be resolved later by the admin path once the offering exists", async () => {
    await submitAcademicCompletionImpl(
      "stu-1",
      { departmentId: "d1", batchId: "b61", sectionId: "s61a" },
      { db, tx },
    );
    await pg.exec(
      `insert into course_offerings(id, course_id, academic_session_id, batch_id, section_id)
       values ('o-61ai','c-ai','as1','b61','s61a')`,
    );
    const { resolvePendingEnrollment } = await import("../admin/enrollments.server.ts");
    const resolved = await resolvePendingEnrollment(db, { studentUserId: "stu-1" });
    assert.deepEqual(resolved.createdOfferingIds, ["o-61ai"]);
    assert.equal(resolved.enrollmentPending, false);
  });

  it("refuses a forged batch id (400) and writes nothing", async () => {
    await assert.rejects(
      () =>
        submitAcademicCompletionImpl(
          "stu-1",
          { departmentId: "d1", batchId: "b-nope", sectionId: "s60a" },
          { db, tx },
        ),
      (err: unknown) => {
        // RegistrationError carries the stable code on `.code`, not in
        // the human message.
        assert.equal((err as { code: string }).code, "INVALID_ACADEMIC_SELECTION");
        assert.equal((err as { status: number }).status, 400);
        return true;
      },
    );
    const req = await pg.query<{ academic_selection: Record<string, unknown> }>(
      `select academic_selection from verification_requests where id = 'req-1'`,
    );
    assert.deepEqual(req.rows[0].academic_selection, {});
  });

  it("refuses a partial selection (400) and writes nothing", async () => {
    await assert.rejects(
      () => submitAcademicCompletionImpl("stu-1", { departmentId: "d1" }, { db, tx }),
      (err: unknown) => {
        assert.equal((err as { code: string }).code, "INVALID_ACADEMIC_SELECTION");
        assert.equal((err as { status: number }).status, 400);
        return true;
      },
    );
    const enrollments = await pg.query<{ n: number }>(
      `select count(*)::int as n from enrollments where student_user_id = 'stu-1'`,
    );
    assert.equal(enrollments.rows[0].n, 0);
  });

  it("refuses an empty selection (400)", async () => {
    await assert.rejects(
      () => submitAcademicCompletionImpl("stu-1", {}, { db, tx }),
      /INVALID_ACADEMIC_SELECTION/i,
    );
  });

  it("refuses a student who already has enrollments (409 ALREADY_COMPLETED) — no silent section switch", async () => {
    await assert.rejects(
      () =>
        submitAcademicCompletionImpl(
          "stu-2",
          { departmentId: "d1", batchId: "b61", sectionId: "s61a" },
          { db, tx },
        ),
      /ALREADY_COMPLETED/,
    );
    // The stored selection and the enrollments are untouched.
    const req = await pg.query<{ academic_selection: Record<string, unknown> }>(
      `select academic_selection from verification_requests where id = 'req-2'`,
    );
    assert.equal(req.rows[0].academic_selection.batchId, "b60");
    const enrollments = await pg.query<{ n: number }>(
      `select count(*)::int as n from enrollments where student_user_id = 'stu-2'`,
    );
    assert.equal(enrollments.rows[0].n, 2);
  });

  it("a suspended student gets 403 and nothing is written", async () => {
    await assert.rejects(
      () =>
        submitAcademicCompletionImpl(
          "stu-3",
          { departmentId: "d1", batchId: "b60", sectionId: "s60a" },
          { db, tx },
        ),
      (err: unknown) => {
        assert.ok(err instanceof StudentSuspendedError);
        return true;
      },
    );
    const req = await pg.query<{ academic_selection: Record<string, unknown> }>(
      `select academic_selection from verification_requests where id = 'req-3'`,
    );
    assert.deepEqual(req.rows[0].academic_selection, {});
    const enrollments = await pg.query<{ n: number }>(
      `select count(*)::int as n from enrollments where student_user_id = 'stu-3'`,
    );
    assert.equal(enrollments.rows[0].n, 0);
  });

  it("a rejected student gets 403 and nothing is written — the lifecycle is untouched", async () => {
    await assert.rejects(
      () =>
        submitAcademicCompletionImpl(
          "stu-4",
          { departmentId: "d1", batchId: "b60", sectionId: "s60a" },
          { db, tx },
        ),
      (err: unknown) => {
        assert.ok(err instanceof StudentNotActiveError);
        return true;
      },
    );
    const profile = await pg.query<{ status: string }>(
      `select status from student_profiles where user_id = 'stu-4'`,
    );
    assert.equal(profile.rows[0].status, "rejected");
  });
});
