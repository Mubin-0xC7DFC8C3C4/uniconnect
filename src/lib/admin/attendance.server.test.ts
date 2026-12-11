/**
 * Admin attendance oversight tests (read-only; no migration).
 *
 * - Overview aggregates per course: sessions held/cancelled,
 *   present/absent over HELD sessions only, rate null with no records,
 *   courses with no sessions still listed (empty state).
 * - A CANCELLED session contributes no records even if a record row
 *   predates the cancellation.
 * - Detail: sessions newest-first + per-student summary.
 * - Filters: course, from/to date bounds, invalid dates refused.
 * - Auth: non-admin (and unknown user) → AdminForbiddenError; no
 *   write of any kind is possible through this module (read-only by
 *   construction — the module exposes no write function).
 *
 * Real throwaway PGLite (all migrations applied); synthetic data only.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createTestPglite } from "../test-pglite.ts";
import {
  AdminForbiddenError,
  getAdminAttendanceCourseImpl,
  getAdminAttendanceOverviewImpl,
  type DbPort,
} from "./attendance.server.ts";

const ADMIN = "admin-1";
const STUDENT = "student-1";
const STUDENT2 = "student-2";
const FACULTY_USER = "faculty-1";

async function seed() {
  const { pg } = await createTestPglite();
  const db: DbPort = {
    query: async (text, params = []) => (await pg.query(text, params)).rows as Record<string, unknown>[],
  };
  await pg.exec(`
    insert into "user"(id, name, email, "emailVerified") values
      ('${ADMIN}','Admin','admin@e2e-test.example', true),
      ('${STUDENT}','Student One','student1@e2e-test.example', true),
      ('${STUDENT2}','Student Two','student2@e2e-test.example', true),
      ('${FACULTY_USER}','Dr Teach','faculty@e2e-test.example', true),
      ('plain-1','Plain User','plain@e2e-test.example', true);
    insert into admin_roles(user_id, role, university) values ('${ADMIN}','platform_admin', null);
    insert into student_profiles(user_id, full_name, phone, personal_email, student_id, status)
      values ('${STUDENT}','Student One','+8801000000001','student1@e2e-test.example','232-115-001','active'),
             ('${STUDENT2}','Student Two','+8801000000002','student2@e2e-test.example','232-115-002','active');
    insert into departments(id, name, code) values ('d1','CSE','CSE');
    insert into programs(id, department_id, name, code) values ('p1','d1','BSc CSE','BSC-CSE');
    insert into batches(id, program_id, batch_no, name) values ('b60','p1',60,'60th');
    insert into sections(id, batch_id, name) values ('s60a','b60','A');
    insert into fac_faculty_profiles(id, user_id, designation, department, approval_status, created_at, updated_at)
      values ('fp-1','${FACULTY_USER}','Lecturer','CSE','APPROVED',now(),now());
    insert into fac_section_courses(id, faculty_profile_id, course_code, course_title, batch_ref, batch_label, section_ref, section_label, max_assignment_marks, max_project_marks, max_others_marks, max_attendance_marks, created_by, created_at, updated_at)
      values ('sc-1','fp-1','CSE-401','Artificial Intelligence','b60','60th','s60a','A',30,20,10,10,'${ADMIN}',now(),now()),
             ('sc-2','fp-1','CSE-402','Machine Learning','b60','60th','s60a','A',30,20,10,10,'${ADMIN}',now(),now());
    -- Course sc-1: two HELD sessions (3 present / 1 absent across
    -- them) + one CANCELLED session that still holds a stale record
    -- row (must not count).
    insert into fac_attendance_sessions(id, section_course_id, session_date, status, created_by, created_at, updated_at)
      values ('ses-1','sc-1','2026-12-01','HELD','${FACULTY_USER}',now(),now()),
             ('ses-2','sc-1','2026-12-03','HELD','${FACULTY_USER}',now(),now()),
             ('ses-3','sc-1','2026-12-05','CANCELLED','${FACULTY_USER}',now(),now());
    update fac_attendance_sessions set cancel_reason = 'Faculty on leave' where id = 'ses-3';
    insert into fac_attendance_records(id, session_id, student_ref, status)
      values ('r-1','ses-1','${STUDENT}','PRESENT'),
             ('r-2','ses-2','${STUDENT}','ABSENT'),
             ('r-3','ses-2','${STUDENT2}','PRESENT'),
             ('r-4','ses-3','${STUDENT}','PRESENT');
    -- Course sc-2: no sessions at all (empty state).
  `);
  return { pg, db };
}

describe("getAdminAttendanceOverviewImpl", () => {
  it("aggregates per course; cancelled sessions contribute no records; empty courses still listed", async () => {
    const { pg, db } = await seed();
    const res = await getAdminAttendanceOverviewImpl(ADMIN, {}, { db });
    assert.equal(res.total, 2);
    assert.equal(res.courses.length, 2);
    const c1 = res.courses.find((c) => c.sectionCourseId === "sc-1")!;
    assert.equal(c1.courseCode, "CSE-401");
    assert.equal(c1.facultyName, "Dr Teach");
    assert.equal(c1.facultyApprovalStatus, "APPROVED");
    assert.equal(c1.sessionsHeld, 2);
    assert.equal(c1.sessionsCancelled, 1);
    // r-4 sits on the CANCELLED session and must not count.
    assert.equal(c1.recordsTotal, 3);
    assert.equal(c1.presentCount, 2);
    assert.equal(c1.absentCount, 1);
    assert.equal(c1.attendancePct, 2 / 3);
    assert.equal(c1.lastSessionDate, "2026-12-05");
    const c2 = res.courses.find((c) => c.sectionCourseId === "sc-2")!;
    assert.equal(c2.sessionsHeld, 0);
    assert.equal(c2.sessionsCancelled, 0);
    assert.equal(c2.recordsTotal, 0);
    assert.equal(c2.attendancePct, null);
    assert.equal(c2.lastSessionDate, null);
    assert.equal(res.totals.sessionsHeld, 2);
    assert.equal(res.totals.sessionsCancelled, 1);
    assert.equal(res.totals.presentCount, 2);
    assert.equal(res.totals.absentCount, 1);
    assert.equal(res.totals.attendancePct, 2 / 3);
    await pg.close();
  });

  it("filters by course and by date range; rejects invalid dates", async () => {
    const { pg, db } = await seed();
    const one = await getAdminAttendanceOverviewImpl(ADMIN, { sectionCourseId: "sc-1" }, { db });
    assert.equal(one.total, 1);
    assert.equal(one.courses[0].sectionCourseId, "sc-1");
    const ranged = await getAdminAttendanceOverviewImpl(
      ADMIN,
      { from: "2026-12-03", to: "2026-12-03" },
      { db },
    );
    const c1 = ranged.courses.find((c) => c.sectionCourseId === "sc-1")!;
    assert.equal(c1.sessionsHeld, 1);
    assert.equal(c1.sessionsCancelled, 0);
    assert.equal(c1.presentCount, 1);
    assert.equal(c1.absentCount, 1);
    await assert.rejects(
      () => getAdminAttendanceOverviewImpl(ADMIN, { from: "03/12/2026" }, { db }),
      /INVALID_INPUT/,
    );
    await assert.rejects(
      () => getAdminAttendanceOverviewImpl(ADMIN, { from: "2026-12-05", to: "2026-12-01" }, { db }),
      /INVALID_INPUT/,
    );
    await pg.close();
  });

  it("refuses non-admins and unknown users", async () => {
    const { pg, db } = await seed();
    await assert.rejects(
      () => getAdminAttendanceOverviewImpl(STUDENT, {}, { db }),
      (e: unknown) => e instanceof AdminForbiddenError,
    );
    await assert.rejects(
      () => getAdminAttendanceOverviewImpl("plain-1", {}, { db }),
      (e: unknown) => e instanceof AdminForbiddenError,
    );
    await assert.rejects(
      () => getAdminAttendanceOverviewImpl("missing-user", {}, { db }),
      (e: unknown) => e instanceof AdminForbiddenError,
    );
    await pg.close();
  });
});

describe("getAdminAttendanceCourseImpl", () => {
  it("returns sessions newest-first and a per-student summary", async () => {
    const { pg, db } = await seed();
    const detail = await getAdminAttendanceCourseImpl(ADMIN, "sc-1", {}, { db });
    assert.equal(detail.course.courseCode, "CSE-401");
    assert.deepEqual(
      detail.sessions.map((s) => s.sessionDate),
      ["2026-12-05", "2026-12-03", "2026-12-01"],
    );
    const cancelled = detail.sessions.find((s) => s.sessionId === "ses-3")!;
    assert.equal(cancelled.status, "CANCELLED");
    assert.equal(cancelled.cancelReason, "Faculty on leave");
    assert.equal(cancelled.presentCount, 0, "a cancelled session shows no attendance");
    assert.equal(cancelled.absentCount, 0);
    assert.equal(detail.students.length, 2);
    const s1 = detail.students.find((s) => s.studentRef === STUDENT)!;
    assert.equal(s1.studentName, "Student One");
    assert.equal(s1.studentId, "232-115-001");
    assert.equal(s1.presentCount, 1);
    assert.equal(s1.absentCount, 1);
    assert.equal(s1.attendancePct, 1 / 2);
    const s2 = detail.students.find((s) => s.studentRef === STUDENT2)!;
    assert.equal(s2.studentName, "Student Two");
    assert.equal(s2.presentCount, 1);
    assert.equal(s2.absentCount, 0);
    assert.equal(s2.attendancePct, 1);
    await pg.close();
  });

  it("404s for an unknown course and refuses non-admins", async () => {
    const { pg, db } = await seed();
    await assert.rejects(
      () => getAdminAttendanceCourseImpl(ADMIN, "no-such-course", {}, { db }),
      /NOT_FOUND/,
    );
    await assert.rejects(
      () => getAdminAttendanceCourseImpl(STUDENT, "sc-1", {}, { db }),
      (e: unknown) => e instanceof AdminForbiddenError,
    );
    await pg.close();
  });
});
