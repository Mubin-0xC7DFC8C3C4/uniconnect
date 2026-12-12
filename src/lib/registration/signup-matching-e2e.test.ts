/**
 * Part 2 end-to-end matching (owner directive 2026-12-11 ~20:57 +06):
 * a student who signs up with the new free-text Department + Batch +
 * Section — while the university has configured nothing — gets the
 * published routine and results linked automatically once the admin
 * publishes, with no further data entry from the student.
 *
 * The chain under test, on a real throwaway PGlite (all migrations):
 *   sign-up trio -> pending selection on the application
 *     -> admin resolution (the approval-time path: resolve + persist
 *        + enrol in every offering of the batch + section)
 *     -> published routine version -> getMyRoutine returns the
 *        student's entries (routine flows to the right account)
 *     -> result record by student ID -> matchResultRecords links it
 *        (results flow to the right account)
 *     -> routine entry by faculty short form -> matchRoutineEntries
 *        links the class to the faculty profile whose short form the
 *        faculty member supplied at sign-up
 *
 * Synthetic data only (*.e2e-test.example). No production data, no
 * push, no deploy. The approval transaction's own enrollment CTE is
 * pinned by source in `review.server.test.ts`; the approval-time
 * best-effort resolution is exercised here through the same
 * helpers it calls (`readOrResolveAcademicSelection` +
 * `createEnrollmentsForBatchSection`).
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createTestPglite } from "../test-pglite.ts";
import type { PGlite } from "@electric-sql/pglite";
import { registerStudent, type DbPort } from "./register.server.ts";
import { readOrResolveAcademicSelection } from "./academic-options.server.ts";
import { createEnrollmentsForBatchSection } from "../admin/enrollments.server.ts";
import { getMyRoutineImpl } from "../routine/student.server.ts";
import {
  matchResultRecords,
  type ResultDb,
} from "../results/match.server.ts";
import {
  matchRoutineEntries,
  type RoutineDb,
} from "../routine/match.server.ts";
import { normalizeStudentId } from "./normalize-student-id.ts";

async function seed(pg: PGlite): Promise<void> {
  await pg.exec(
    `insert into "user"(id, name, email, "emailVerified") values
      ('admin-1','Admin One','admin@e2e-test.example', true),
      ('fac-1','Dr SAS Faculty','sas@e2e-test.example', true);
     insert into departments(id, name, code) values ('d1','CSE','CSE');
     insert into programs(id, department_id, name, code) values ('p1','d1','BSc CSE','BSC-CSE');
     insert into batches(id, program_id, batch_no, name) values ('b60','p1',60,'60th');
     insert into sections(id, batch_id, name) values ('s60a','b60','A');
     insert into academic_sessions(id, name, term, year, status)
       values ('as1','Autumn 2026','Autumn',2026,'active');
     insert into courses(id, code, title, short_form) values
       ('c-ai','CSE-421','Artificial Intelligence','AI'),
       ('c-dsp','CSE-134','Data Structures Lab','DSP');
     insert into course_offerings(id, course_id, academic_session_id, batch_id, section_id)
       values ('o-ai','c-ai','as1','b60','s60a'),
              ('o-dsp','c-dsp','as1','b60','s60a');
     -- The faculty member supplied short form SAS at sign-up; the
     -- admin confirmed it at approval, so the host row carries it.
     insert into faculty_profiles(id, user_id, designation, department_id, short_form, approval_status)
       values ('fp-1','fac-1','Lecturer','d1','SAS','APPROVED');
     -- A published routine version for Autumn 2026, batch 60/A.
     insert into routine_uploads(id, uploaded_by, original_filename, storage_key, academic_session_id, status)
       values ('ru-1','admin-1','routine-autumn-2026.pdf','routines/ru-1.pdf','as1','published');
     insert into routine_entries(id, routine_upload_id, course_offering_id, day_of_week, start_time, end_time, room, batch_id, section_id, faculty_profile_id, course_short_form_raw, faculty_short_form_raw, match_status)
       values ('re-1','ru-1','o-ai',0,'09:00','10:30','R-301','b60','s60a','fp-1','AI','SAS','matched'),
              ('re-2','ru-1','o-dsp',2,'11:00','12:30','R-301','b60','s60a','fp-1','DSP','SAS','matched');
     insert into routine_versions(id, academic_session_id, routine_upload_id, version_no, published_by, is_current)
       values ('rv-1','as1','ru-1',1,'admin-1',true)`,
  );
}

describe("sign-up values flow into published routine + results automatically (Part 2)", () => {
  let pg: PGlite;
  let db: DbPort;
  beforeEach(async () => {
    ({ pg } = await createTestPglite());
    await seed(pg);
    db = {
      query: async (text, params = []) => (await pg.query(text, params)).rows as Record<string, unknown>[],
    };
  });

  /** Run registerStudent's transaction against this file's PGlite. */
  function run<T>(fn: (db: DbPort) => Promise<T>): Promise<T> {
    return pg.transaction(async (tx) => {
      const txDb: DbPort = {
        query: async (text, params = []) =>
          (await tx.query(text, params)).rows as Record<string, unknown>[],
      };
      return fn(txDb);
    }) as Promise<T>;
  }

  it("student: trio -> pending -> resolve -> enrol -> published routine appears on their account", async () => {
    // 1. Sign-up while nothing extra is configured: the trio is the
    // only academic information the student supplies.
    const registered = await registerStudent(
      {
        fullName: "Ayesha Rahman",
        studentId: "232-115-310",
        phone: "+8801712345678",
        personalEmail: "ayesha@e2e-test.example",
        password: "CorrectHorse9!",
        confirmPassword: "CorrectHorse9!",
        department: "CSE",
        batch: "60",
        section: "A",
      },
      { db: run },
    );
    const userId = registered.userId;
    const stored = await pg.query<{ academic_selection: Record<string, unknown> }>(
      `select academic_selection from verification_requests where id = $1`,
      [registered.verificationRequestId],
    );
    assert.deepEqual(stored.rows[0].academic_selection, {
      departmentName: "CSE",
      batchNo: 60,
      sectionName: "A",
      pending: true,
    });

    // 2. The admin path (the same helpers the approval-time
    // best-effort step calls): resolve the pending values against
    // the now-configured rows and enrol in every offering.
    const resolved = await readOrResolveAcademicSelection(db, userId);
    assert.equal(resolved?.batchId, "b60");
    assert.equal(resolved?.sectionId, "s60a");
    const created = await createEnrollmentsForBatchSection(db, {
      studentUserId: userId,
      batchId: resolved!.batchId,
      sectionId: resolved!.sectionId,
    });
    assert.deepEqual(created.createdOfferingIds.sort(), ["o-ai", "o-dsp"]);

    // 3. The student activates (profile active) and opens their
    // routine: the published version's 60/A entries are there.
    await pg.query(`update student_profiles set status = 'active' where user_id = $1`, [userId]);
    const routine = await getMyRoutineImpl(userId, { db });
    assert.equal(routine.enrolled, true);
    assert.equal(routine.batchNo, 60);
    assert.equal(routine.section, "A");
    assert.equal(routine.sessionName, "Autumn 2026");
    assert.equal(routine.versionNo, 1);
    assert.equal(routine.entries.length, 2);
    assert.deepEqual(
      routine.entries.map((e) => e.courseCode).sort(),
      ["CSE-134", "CSE-421"],
    );
    assert.ok(routine.entries.every((e) => e.facultyShortForm === "SAS"));

    // 4. Results: a record printed with the student's dashed ID
    // links automatically — the ID was collected at sign-up.
    const resultDb: ResultDb = {
      findStudentsByStudentId: async (studentId) => {
        const rows = await pg.query<{ user_id: string }>(
          // Active-only, mirroring createSqlResultDb (2026-12-12):
          // the student above was activated before matching.
          `select user_id from student_profiles where status = 'active' and replace(replace(upper(btrim(student_id)), '-', ''), ' ', '') = $1 order by user_id`,
          [normalizeStudentId(studentId)],
        );
        return rows.rows.map((r) => ({ userId: r.user_id }));
      },
      findCourseByCode: async (code) => {
        const rows = await pg.query<{ id: string; credit: string | null }>(
          `select id, credit from courses where upper(btrim(code)) = $1 limit 1`,
          [code.trim().toUpperCase()],
        );
        return rows.rows[0] ? { id: rows.rows[0].id, credit: rows.rows[0].credit } : null;
      },
      existingAttempt: async () => false,
    };
    const matched = await matchResultRecords(
      [
        {
          studentIdRaw: "232-115-310",
          courseCodeRaw: "CSE-421",
          courseTitleRaw: "Artificial Intelligence",
          letterGrade: "A",
          gradePoint: "3.75",
          status: "regular",
          ocrConfidence: 0.99,
          ambiguous: false,
          page: 1,
        },
        {
          studentIdRaw: "232-115-999",
          courseCodeRaw: "CSE-421",
          courseTitleRaw: "Artificial Intelligence",
          letterGrade: "B",
          gradePoint: "3.00",
          status: "regular",
          ocrConfidence: 0.99,
          ambiguous: false,
          page: 1,
        },
      ],
      resultDb,
      { semesterId: null, academicSessionId: "as1" },
    );
    assert.equal(matched.summary.matched, 1);
    assert.equal(matched.summary.unknownStudent, 1);
    assert.equal(matched.records[0].matchStatus, "matched");
    assert.equal(matched.records[0].studentUserId, userId);
    assert.equal(matched.records[0].courseId, "c-ai");
    assert.equal(matched.records[1].matchStatus, "unknown_student");
  });

  it("faculty: a routine entry keyed by the sign-up short form links to the faculty profile", async () => {
    const routineDb: RoutineDb = {
      findCourseByShortForm: async (shortForm) => {
        const rows = await pg.query<{ id: string; code: string }>(
          `select id, code from courses where upper(btrim(short_form)) = $1 limit 1`,
          [shortForm.trim().toUpperCase()],
        );
        return rows.rows[0] ? { id: rows.rows[0].id, code: rows.rows[0].code } : null;
      },
      findFacultyByShortForm: async (shortForm) => {
        const rows = await pg.query<{ id: string }>(
          `select id from faculty_profiles where upper(btrim(short_form)) = $1`,
          [shortForm.trim().toUpperCase()],
        );
        return rows.rows.map((r) => ({ id: r.id }));
      },
      findBatch: async (batchNo) => {
        const rows = await pg.query<{ id: string }>(
          `select id from batches where batch_no = $1 limit 1`,
          [Number(batchNo)],
        );
        return rows.rows[0] ? { id: rows.rows[0].id } : null;
      },
      findSection: async (batchId, name) => {
        const rows = await pg.query<{ id: string }>(
          `select id from sections where batch_id = $1 and upper(btrim(name)) = $2 limit 1`,
          [batchId, name.trim().toUpperCase()],
        );
        return rows.rows[0] ? { id: rows.rows[0].id } : null;
      },
      findOffering: async (courseId, sessionId, batchId, sectionId) => {
        if (!sessionId) return null;
        const rows = await pg.query<{ id: string }>(
          `select id from course_offerings where course_id = $1 and academic_session_id = $2 and batch_id = $3 and section_id = $4 limit 1`,
          [courseId, sessionId, batchId, sectionId],
        );
        return rows.rows[0] ? { id: rows.rows[0].id } : null;
      },
    };
    const { entries, summary } = await matchRoutineEntries(
      [
        {
          batchNo: "60",
          batchLabel: "60 A",
          section: "A",
          studentCount: null,
          dayOfWeek: 0,
          dayName: "Sunday",
          slotIndex: 1,
          startTime: "09:00",
          endTime: "10:30",
          courseShortForm: "AI",
          room: "R-301",
          facultyShortForm: "SAS",
          rawCourse: "AI",
          rawRoom: "R-301",
          rawFaculty: "SAS",
          page: 1,
        },
        {
          batchNo: "60",
          batchLabel: "60 A",
          section: "A",
          studentCount: null,
          dayOfWeek: 0,
          dayName: "Sunday",
          slotIndex: 2,
          startTime: "10:45",
          endTime: "12:15",
          courseShortForm: "AI",
          room: "R-301",
          facultyShortForm: "ZZZ",
          rawCourse: "AI",
          rawRoom: "R-301",
          rawFaculty: "ZZZ",
          page: 1,
        },
      ],
      routineDb,
      "as1",
    );
    assert.equal(summary.matched, 2);
    assert.equal(summary.unknownFaculty, 1);
    assert.equal(entries[0].matchStatus, "matched");
    assert.equal(entries[0].facultyProfileId, "fp-1");
    assert.equal(entries[0].courseOfferingId, "o-ai");
    // Unlinked teacher initial no longer blocks (owner 2026-12-12):
    // entry matches with the initial preserved as data.
    assert.equal(entries[1].matchStatus, "matched");
    assert.equal(entries[1].facultyProfileId, null);
  });
});
